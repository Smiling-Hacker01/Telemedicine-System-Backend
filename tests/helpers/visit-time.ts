import { prisma } from "../../src/config/database.js";

/**
 * Moves a booked consultation so it starts a few minutes from now, as if the
 * day of the visit had come. Its room opens 10 minutes before the start, so
 * the doctor can then start it. The booked length is kept.
 */
export async function bringVisitForward(
  consultationId: string,
  startsInMinutes = 5,
): Promise<void> {
  const c = await prisma.consultation.findUniqueOrThrow({
    where: { id: consultationId },
    select: { scheduledStartTime: true, scheduledEndTime: true },
  });
  const length = c.scheduledEndTime.getTime() - c.scheduledStartTime.getTime();
  const start = new Date(Date.now() + startsInMinutes * 60_000);
  await prisma.consultation.update({
    where: { id: consultationId },
    data: {
      scheduledStartTime: start,
      scheduledEndTime: new Date(start.getTime() + length),
    },
  });
}
