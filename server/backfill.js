import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

async function backfill() {
  const users = await prisma.user.findMany();
  for (const user of users) {
    const res = await prisma.shipment.updateMany({
      where: { receiverEmail: user.email, receiverId: null },
      data: { receiverId: user.id }
    });
    if (res.count > 0) {
      console.log(`Backfilled ${res.count} shipments for ${user.email}`);
    }
  }
  console.log("Done");
}
backfill();
