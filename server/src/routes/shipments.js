import { Router } from "express";
import { PrismaClient } from "@prisma/client";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { registerShipmentOnChain } from "../services/blockchain.js";
import { sendDelayFlagEmail } from "../services/emailService.js";
import { z } from "zod";

const prisma = new PrismaClient();
const router = Router();

const createShipmentSchema = z.object({
  item: z.string().min(1).regex(/^[^<>]*$/, "HTML tags are not allowed (XSS prevention)"),
  origin: z.string().min(1).regex(/^[^<>]*$/, "HTML tags are not allowed (XSS prevention)"),
  destination: z.string().min(1).regex(/^[^<>]*$/, "HTML tags are not allowed (XSS prevention)"),
  maxTemp: z.number(),
  maxHumidity: z.number(),
  escrowValue: z.number().gt(0, "Escrow value must be strictly greater than 0"),
  receiverEmail: z.string().email().optional().or(z.literal("")),
  assignedSensorId: z.string().optional().or(z.literal("")),
});

// List shipments — Admin sees all, Shipper sees own, Receiver sees own
router.get("/", requireAuth, async (req, res) => {
  const { userId, role } = req.auth;
  let where = {};
  if (role === "SHIPPER") where = { shipperId: userId };
  if (role === "RECEIVER") where = { receiverId: userId };

  const shipments = await prisma.shipment.findMany({
    where,
    
    orderBy: { createdAt: "desc" },
  });
  const readings = await Promise.all(shipments.map(s => prisma.sensorReading.findFirst({ where: { shipmentId: s.id }, orderBy: { createdAt: "desc" } }))); for (let i = 0; i < shipments.length; i++) { shipments[i].readings = readings[i] ? [readings[i]] : []; } res.json(shipments);
});

// Register a new shipment — Shipper or Admin only
router.post("/", requireAuth, requireRole("SHIPPER", "ADMIN"), async (req, res) => {
  try {
    const validated = createShipmentSchema.parse(req.body);
    const { item, origin, destination, maxTemp, maxHumidity, escrowValue, receiverEmail, assignedSensorId } = validated;

    const receiver = receiverEmail
      ? await prisma.user.findUnique({ where: { email: receiverEmail } })
      : null;

    let shipment;
    let attempts = 0;
    while (attempts < 3) {
      try {
        const shipmentCode = `SHP-${Math.floor(100000 + Math.random() * 900000)}`; // 6 digits
        shipment = await prisma.shipment.create({
          data: {
            shipmentCode,
            item,
            origin,
            destination,
            maxTemp,
            maxHumidity,
            escrowValue,
            assignedSensorId,
            shipperId: req.auth.userId,
            receiverId: receiver?.id,
            receiverEmail: receiverEmail || null,
          },
        });
        break; // Success
      } catch (e) {
        if (e.code === 'P2002') { // Prisma unique constraint violation
          attempts++;
          if (attempts >= 3) throw new Error("Failed to generate unique shipment code");
        } else {
          throw e;
        }
      }
    }

    // Write the shipment onto the Sepolia registry contract asynchronously so it doesn't block the UI response
    registerShipmentOnChain(shipment)
      .then(txHash => prisma.shipment.update({ where: { id: shipment.id }, data: { onChainTxHash: txHash } }))
      .catch(err => console.warn("On-chain registration failed/skipped:", err.message));
    
    res.status(201).json(shipment);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: "Validation failed", details: err.errors });
    }
    res.status(500).json({ error: err.message });
  }
});

// Shipper or Receiver flags a shipment as delayed
router.post("/:id/flag-delay", requireAuth, requireRole("SHIPPER", "RECEIVER"), async (req, res) => {
  try {
    const shipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.id } });
    if (!shipment) return res.status(404).json({ error: "Shipment not found" });
    if (shipment.shipperId !== req.auth.userId && shipment.receiverId !== req.auth.userId) {
      return res.status(403).json({ error: "Not authorized" });
    }

    await prisma.shipment.update({
      where: { shipmentCode: req.params.id },
      data: { adminFlagged: true }
    });

    sendDelayFlagEmail(shipment);

    res.json({ message: "Shipment flagged for admin review." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin resolves a flagged or disputed shipment
router.post("/:id/admin-resolve", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    const { action } = req.body; // "REFUND_RECEIVER" or "RELEASE_FUNDS"
    const shipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.id } });
    if (!shipment) return res.status(404).json({ error: "Shipment not found" });
    if (shipment.status === "DELIVERED" || shipment.status === "REFUNDED") return res.status(400).json({ error: "Shipment is already resolved" });

    if (action === "REFUND_RECEIVER") {
      // Call blockhain dispute
      const { disputeEscrowOnChain } = await import("../services/blockchain.js");
      try {
        await disputeEscrowOnChain(shipment.shipmentCode);
      } catch (err) {
         console.warn("On-chain dispute failed:", err.message);
      }
      await prisma.shipment.update({
        where: { shipmentCode: req.params.id },
        data: { status: "REFUNDED", adminFlagged: false }
      });
      // Notify receiver via DB and email
      if (shipment.receiverId || shipment.receiverEmail) {
        if (shipment.receiverId) {
          await prisma.notification.create({
            data: {
              userId: shipment.receiverId,
              message: `Admin has manually revoked contract for ${shipment.shipmentCode}. Refund issued.`,
            }
          });
        }
        
        // Trigger dispute notification
        const { sendDisputeEmail } = await import("../services/emailService.js");
        sendDisputeEmail(shipment, "Admin manually refunded the shipment.");
      }
    } else if (action === "RELEASE_FUNDS") {
      // Call blockchain release
      const { releaseEscrowOnChain } = await import("../services/blockchain.js");
      try {
        await releaseEscrowOnChain(shipment.shipmentCode);
      } catch (err) {
         console.warn("On-chain release failed:", err.message);
      }
      await prisma.shipment.update({
        where: { shipmentCode: req.params.id },
        data: { status: "DELIVERED", adminFlagged: false }
      });
      // Notify shipper
      await prisma.notification.create({
        data: {
          userId: shipment.shipperId,
          message: `Admin has manually released funds for ${shipment.shipmentCode}.`,
        }
      });
      
      const { sendDeliveryEmail } = await import("../services/emailService.js");
      sendDeliveryEmail(shipment);
    } else {
      return res.status(400).json({ error: "Invalid action" });
    }

    res.json({ message: "Shipment resolved successfully." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin reships a disputed shipment
router.post("/:id/admin-reship", requireAuth, requireRole("ADMIN"), async (req, res) => {
  try {
    const oldShipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.id } });
    if (!oldShipment) return res.status(404).json({ error: "Shipment not found" });
    if (oldShipment.status !== "DISPUTED" && !oldShipment.adminFlagged) return res.status(400).json({ error: "Only disputed or flagged shipments can be reshipped" });

    const newShipmentCode = "SHP-" + Math.floor(100000 + Math.random() * 900000);
    const newShipment = await prisma.shipment.create({
      data: {
        shipmentCode: newShipmentCode,
        item: oldShipment.item,
        origin: oldShipment.origin,
        destination: oldShipment.destination,
        maxTemp: oldShipment.maxTemp,
        maxHumidity: oldShipment.maxHumidity,
        escrowValue: oldShipment.escrowValue,
        shipperId: oldShipment.shipperId,
        receiverId: oldShipment.receiverId,
        receiverEmail: oldShipment.receiverEmail,
        assignedSensorId: oldShipment.assignedSensorId,
        status: "PENDING",
      }
    });

    await prisma.shipment.update({
      where: { shipmentCode: req.params.id },
      data: { status: "RESHIPPED" }
    });

    const { sendReshipEmail } = await import("../services/emailService.js");
    sendReshipEmail(oldShipment, newShipmentCode);

    res.json({ message: "Reshipped successfully", shipmentCode: newShipmentCode });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetch historical sensor telemetry for a shipment (for charting)
router.get("/:shipmentCode/readings", requireAuth, async (req, res) => {
  try {
    const shipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.shipmentCode } });
    if (!shipment) return res.status(404).json({ error: "Shipment not found" });

    // Ensure user has access
    if (req.auth.role === "SHIPPER" && shipment.shipperId !== req.auth.userId) return res.status(403).json({ error: "Not authorized" });
    if (req.auth.role === "RECEIVER" && shipment.receiverId !== req.auth.userId) return res.status(403).json({ error: "Not authorized" });

    const readings = await prisma.sensorReading.findMany({
      where: { shipmentId: shipment.id },
      orderBy: { createdAt: "asc" }
    });
    res.json(readings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Receiver submits feedback and rating for a delivered shipment
router.post("/:shipmentCode/feedback", requireAuth, requireRole("RECEIVER"), async (req, res) => {
  try {
    const { rating, feedback } = req.body;
    if (rating < 1 || rating > 5) return res.status(400).json({ error: "Rating must be between 1 and 5" });

    const shipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.shipmentCode } });
    if (!shipment) return res.status(404).json({ error: "Shipment not found" });
    if (shipment.receiverId !== req.auth.userId) return res.status(403).json({ error: "Not your shipment" });
    if (shipment.status !== "DELIVERED" && shipment.status !== "DISPUTED") return res.status(400).json({ error: "Can only rate delivered or disputed shipments" });

    const updated = await prisma.shipment.update({
      where: { shipmentCode: req.params.shipmentCode },
      data: { rating, feedback }
    });

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


  // Simulation: force shipment to DELIVERED when the frontend simulation completes
  router.post("/:id/simulate-delivery", requireAuth, async (req, res) => {
    try {
      const shipment = await prisma.shipment.findUnique({ where: { shipmentCode: req.params.id } });
      if (!shipment) return res.status(404).json({ error: "Shipment not found" });
      if (shipment.status !== "DELIVERED") {
        await prisma.shipment.update({
          where: { shipmentCode: req.params.id },
          data: { status: "DELIVERED" }
        });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

export default router;
