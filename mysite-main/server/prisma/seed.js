/**
 * 建立第一個系統管理員帳號 (正式環境初始化用)
 * - 讀取環境變數 ADMIN_EMAIL / ADMIN_PASSWORD
 * - 帳號已存在則略過，不會覆蓋既有密碼，因此每次部署都可安全執行
 */
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;

  if (!email || !password) {
    console.log('[seed] 未設定 ADMIN_EMAIL / ADMIN_PASSWORD，略過建立管理員');
    return;
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`[seed] 管理員 ${email} 已存在，略過`);
    return;
  }

  await prisma.user.create({
    data: {
      email,
      name: '系統管理員',
      role: 'ADMIN',
      department: '計資中心',
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
  console.log(`[seed] 已建立管理員帳號 ${email}`);
}

main()
  .catch((err) => {
    console.error('[seed] 失敗:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
