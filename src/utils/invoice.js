function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Calculates restaurant invoice totals.
 * Matches SOP illustrative example:
 *   Paneer Butter Masala x2 (500) + Butter Naan x4 (160) + Cold Drink x2 (100) = 760
 *   GST 5% = 38
 *   Grand Total = 798
 */
function calculateInvoiceTotals({
  items = [],
  discountType = 'flat', // 'flat' | 'percent'
  discountValue = 0,
  serviceChargePercent = 0,
  gstPercent = 5,
}) {
  const subtotal = round2(
    items.reduce((sum, item) => {
      const unit = Number(item.unitPrice ?? item.price ?? 0);
      const addons = Array.isArray(item.addons)
        ? item.addons.reduce((aSum, a) => aSum + Number(a.price || 0), 0)
        : 0;
      const qty = Number(item.quantity ?? item.qty ?? 1);
      return sum + (unit + addons) * qty;
    }, 0)
  );

  const rawDiscount =
    discountType === 'percent'
      ? subtotal * (Math.max(0, Math.min(100, Number(discountValue) || 0)) / 100)
      : Math.max(0, Number(discountValue) || 0);
  const discountAmount = round2(Math.min(subtotal, rawDiscount));
  const taxableAmount = round2(Math.max(0, subtotal - discountAmount));
  const serviceChargeAmount = round2(
    taxableAmount * (Math.max(0, Number(serviceChargePercent) || 0) / 100)
  );
  const gstBase = round2(taxableAmount + serviceChargeAmount);
  const gstAmount = round2(gstBase * (Math.max(0, Number(gstPercent) || 0) / 100));
  const cgstAmount = round2(gstAmount / 2);
  const sgstAmount = round2(gstAmount - cgstAmount);
  const grandTotal = round2(gstBase + gstAmount);

  return {
    subtotal,
    discountType,
    discountValue: Number(discountValue) || 0,
    discountAmount,
    serviceChargePercent: Number(serviceChargePercent) || 0,
    serviceChargeAmount,
    gstPercent: Number(gstPercent) || 0,
    cgstAmount,
    sgstAmount,
    gstAmount,
    grandTotal,
  };
}

function nextInvoiceNumber(existingInvoices = [], prefix = 'INV') {
  const now = new Date();
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const matching = existingInvoices
    .map((inv) => inv.invoiceNumber || '')
    .filter((num) => num.startsWith(`${prefix}-${ym}-`));
  let maxSeq = 0;
  for (const num of matching) {
    const seq = parseInt(num.split('-').pop(), 10);
    if (!Number.isNaN(seq) && seq > maxSeq) maxSeq = seq;
  }
  return `${prefix}-${ym}-${String(maxSeq + 1).padStart(4, '0')}`;
}

function nextKotNumber(existingKots = []) {
  let maxSeq = 0;
  for (const k of existingKots) {
    const seq = parseInt(String(k.kotNumber || '').replace(/\D/g, ''), 10);
    if (!Number.isNaN(seq) && seq > maxSeq) maxSeq = seq;
  }
  return `KOT-${String(maxSeq + 1).padStart(4, '0')}`;
}

module.exports = {
  round2,
  calculateInvoiceTotals,
  nextInvoiceNumber,
  nextKotNumber,
};
