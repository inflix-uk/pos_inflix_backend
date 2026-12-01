const mongoose = require('mongoose');
const asyncHandler = require('../middleware/asyncHandler');
const { getTenantIdFromReq } = require('../middleware/auth');
const { getUserLocationScope } = require('../utils/dashboardHelpers');
const stockMovementService = require('../services/stockMovementService');

// @desc    Stock in / stock out (units and cost value) for a date range, optionally one branch
// @route   GET /api/purchases/stock-movement?from=YYYY-MM-DD&to=YYYY-MM-DD&locationId=&productType=
// @access  Private (stock.view or purchase.view, and report.view because it covers past sales)
exports.getStockMovement = asyncHandler(async (req, res) => {
    const { from, to } = req.query;
    const range = stockMovementService.parseRange(from, to);
    if (range.error) return res.status(400).json({ success: false, message: range.error });

    const locationId = String(req.query.locationId || '').trim();
    if (locationId && !mongoose.Types.ObjectId.isValid(locationId)) {
        return res.status(400).json({ success: false, message: 'Invalid location' });
    }
    const scope = getUserLocationScope(req.user);
    if (locationId && scope && !scope.includes(locationId)) {
        return res.status(403).json({ success: false, message: 'Not allowed to view this location' });
    }
    const productType = ['serial', 'non-serial'].includes(req.query.productType) ? req.query.productType : 'all';

    const data = await stockMovementService.getStockMovement({
        tenantId: getTenantIdFromReq(req),
        start: range.start,
        end: range.end,
        locationIds: locationId ? [locationId] : scope,
        productType,
    });
    res.status(200).json({ success: true, data: { from, to, locationId: locationId || null, productType, ...data } });
});
