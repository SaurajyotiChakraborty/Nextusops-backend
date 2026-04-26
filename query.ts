import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  const notifs = await prisma.notification.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10
  })
  
  const users = await prisma.user.findMany({
      select: { email: true, notifyDeployments: true, notifyAIOps: true }
  })
  
  const recs = await prisma.aIRecommendation.findMany({
      orderBy: { createdAt: 'desc' },
      take: 5
  })
  
  console.log('--- RECENT NOTIFICATIONS ---')
  console.log(JSON.stringify(notifs, null, 2))
  
  console.log('\n--- USERS ---')
  console.log(JSON.stringify(users, null, 2))
  
  console.log('\n--- AI RECOMMENDATIONS ---')
  console.log(JSON.stringify(recs, null, 2))
}

main().catch(console.error).finally(() => prisma.$disconnect())
