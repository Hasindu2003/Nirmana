const path = require('path');
const fs = require('fs');
const { Op } = require('sequelize');
const {
  sequelize,
  User,
  Customer,
  Order,
  StockItem,
  StockTransaction,
  PosSale,
  PosSaleItem,
  QuickPrintJob,
  QuickPrintFile,
  AuditLog,
  PhoneVerification,
  Payment,
} = require('../models');
const dashboardService = require('../services/dashboardService');

async function clearFakeData() {
  console.log('--- Clearing all dummy data from the system ---');

  if (sequelize.getDialect() === 'sqlite') {
    await sequelize.query('PRAGMA foreign_keys = OFF;');
  }

  // 1. Delete transactional line items and payments first
  if (PosSaleItem) {
    const saleItemsDeleted = await PosSaleItem.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared POS Sale Items (${saleItemsDeleted} removed)`);
  }

  if (Payment) {
    const paymentsDeleted = await Payment.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Payments (${paymentsDeleted} removed)`);
  }

  if (PosSale) {
    const salesDeleted = await PosSale.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared POS Sales (${salesDeleted} removed)`);
  }

  if (QuickPrintFile) {
    const qpFilesDeleted = await QuickPrintFile.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Quick Print Files (${qpFilesDeleted} removed)`);
  }

  if (QuickPrintJob) {
    const qpJobsDeleted = await QuickPrintJob.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Quick Print Jobs (${qpJobsDeleted} removed)`);
  }

  if (Order) {
    const ordersDeleted = await Order.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Orders (${ordersDeleted} removed)`);
  }

  if (StockTransaction) {
    const transactionsDeleted = await StockTransaction.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Stock Transactions (${transactionsDeleted} removed)`);
  }

  if (Customer) {
    const customersDeleted = await Customer.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Customers (${customersDeleted} removed)`);
  }

  if (StockItem) {
    const stockItemsDeleted = await StockItem.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Stock Items (${stockItemsDeleted} removed)`);
  }

  if (AuditLog) {
    const auditDeleted = await AuditLog.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Audit Logs (${auditDeleted} removed)`);
  }

  if (PhoneVerification) {
    const pvDeleted = await PhoneVerification.destroy({ where: {} }).catch(() => 0);
    console.log(`✓ Cleared Phone Verifications (${pvDeleted} removed)`);
  }

  // 2. Remove test users and preserve only primary admin
  const usersDeleted = await User.destroy({
    where: {
      username: { [Op.ne]: 'admin' },
    },
  }).catch(() => 0);
  console.log(`✓ Cleared Test Users (${usersDeleted} removed, admin preserved)`);

  // 3. Reset SQLite auto-increment sequences if SQLite
  if (sequelize.getDialect() === 'sqlite') {
    try {
      await sequelize.query('DELETE FROM sqlite_sequence;');
      console.log('✓ Reset SQLite ID sequences.');
    } catch (e) {}
    await sequelize.query('PRAGMA foreign_keys = ON;');
  }

  // 4. Clean up uploaded files to free disk space (preserve .gitkeep)
  const uploadDirs = [
    path.join(__dirname, '../../public/uploads/quick-print'),
    path.join(__dirname, '../../public/uploads/slips'),
  ];
  let cleanedFilesCount = 0;
  for (const dir of uploadDirs) {
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file !== '.gitkeep') {
          try {
            fs.unlinkSync(path.join(dir, file));
            cleanedFilesCount++;
          } catch (e) {}
        }
      }
    }
  }
  console.log(`✓ Cleaned temporary upload files to free disk space (${cleanedFilesCount} files removed)`);

  // 5. Ensure default admin user exists and is active with synchronized password
  let existingAdmin = await User.findOne({ where: { username: 'admin' } });
  if (!existingAdmin) {
    await User.create({
      username: 'admin',
      email: 'admin@nirmana.lk',
      password: 'Password123!',
      fullName: 'Nirmana Shop Manager',
      role: 'ADMIN',
      phone: '0771234567',
      isActive: true,
    });
    console.log('✓ Initialized default admin user (admin / Password123!)');
  } else {
    existingAdmin.password = 'Password123!';
    existingAdmin.role = 'ADMIN';
    existingAdmin.fullName = 'Nirmana Shop Manager';
    existingAdmin.phone = '0771234567';
    existingAdmin.isActive = true;
    await existingAdmin.save();
    console.log('✓ Preserved and verified primary admin user (admin / Password123!).');
  }

  // 6. Ensure default quick sell materials exist
  await dashboardService.ensureQuickSellMaterials();
  console.log('✓ Initialized baseline quick sell materials (A4/A3 B&W, Color, Sticker).');

  console.log('--- All dummy data successfully removed! System is now clean and production-ready. ---');
}

if (require.main === module) {
  clearFakeData()
    .then(() => {
      console.log('Clean execution complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Error clearing fake data:', err);
      process.exit(1);
    });
}

module.exports = clearFakeData;
