import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  const notifs = await prisma.notification.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10
  })
  console.log('--- RECENT NOTIFICATIONS ---')
  console.dir(notifs, { depth: null })
  
  const users = await prisma.user.findMany({
      select: { email: true, notifyDeployments: true, notifyAIOps: true }
  })
  console.log('\n--- USERS ---')
  console.dir(users, { depth: null })
}

main().catch(console.error).finally(() => prisma.$disconnect())
