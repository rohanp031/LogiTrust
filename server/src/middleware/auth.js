import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

export function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: "Missing token" });
  try {
    const token = authHeader.replace("Bearer ", "");
    req.auth = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export function requireRole(...roles) {
  return async (req, res, next) => {
    if (!req.auth) return res.status(401).json({ error: "Not authenticated" });
    
    // Fetch fresh role from DB in case JWT is stale (e.g. user was promoted)
    try {
      const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
      if (!user) return res.status(401).json({ error: "User not found" });
      
      // Update req.auth.role with the source of truth
      req.auth.role = user.role;
      
      if (!roles.map(r => r.trim().toUpperCase()).includes(req.auth.role.trim().toUpperCase())) {
        return res.status(403).json({ error: "Insufficient role permissions" });
      }
      next();
    } catch (err) {
      return res.status(500).json({ error: "Database error during role verification" });
    }
  };
}
