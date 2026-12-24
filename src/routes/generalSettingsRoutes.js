const express = require('express');
const router = express.Router();
const { protect, requirePermission } = require('../middleware/auth');
const {
    getGeneralSettings,
    updateSalesAutoSelectAccount,
    updateSalesMode,
    updateSalesHideSuppliers,
    getSalesVat,
    updateSalesVat,
    updateNegativeStock,
    updateAccountBalanceAtCheckout,
    updateRefundOtpThreshold,
    setupAdminTotp,
    verifyAndEnableAdminTotp,
    disableAdminTotp
} = require('../controllers/generalSettingsController');

router.use(protect);

router.get('/', requirePermission('settings.view'), getGeneralSettings);
router.put('/sales-auto-select-account', requirePermission('settings.manage'), updateSalesAutoSelectAccount);
router.put('/sales-mode', requirePermission('settings.manage'), updateSalesMode);
router.put('/sales-hide-suppliers', requirePermission('settings.manage'), updateSalesHideSuppliers);
router.get('/sales-vat', requirePermission('sale.create', 'sale.view', 'settings.view'), getSalesVat);
router.put('/sales-vat', requirePermission('settings.manage'), updateSalesVat);
router.put('/negative-stock', requirePermission('settings.manage'), updateNegativeStock);
router.put('/account-balance-at-checkout', requirePermission('settings.manage'), updateAccountBalanceAtCheckout);
router.put('/refund-otp-threshold', requirePermission('settings.manage'), updateRefundOtpThreshold);

module.exports = router;
