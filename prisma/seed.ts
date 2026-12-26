import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
const db = new PrismaClient();
async function main() {
  await db.match.upsert({ where: { id: 'demo' }, update: {}, create: { id: 'demo', name: 'Krikbuzz Live · Demo T20', battingTeam: 'Mumbai Mariners', bowlingTeam: 'Chennai Kings' } });
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email = process.env.ADMIN_EMAIL.toLowerCase();
    const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await db.user.upsert({ where: { email }, update: { role: 'ADMIN', passwordHash }, create: { email, name: 'Match Admin', passwordHash, role: 'ADMIN' } });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => db.$disconnect());
