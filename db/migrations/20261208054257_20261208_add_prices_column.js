/**
 * Add prices JSON column to ticu_items and populate with manual prices
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema
    .table('ticu_items', function(table) {
      table.json('prices').nullable().after('description');
    })
    .then(function() {
      // Update books with manual prices per currency
      const bookPrices = [
        { id: 1, prices: { USD: 6.54, KES: 650, ZAR: 95, NGN: 4500, GHS: 75, EGP: 180, MAD: 55, TND: 18, XOF: 3200, XAF: 3200, EUR: 6.00, GBP: 5.20 } },
        { id: 2, prices: { USD: 2.69, KES: 280, ZAR: 40, NGN: 1800, GHS: 30, EGP: 70, MAD: 22, TND: 7, XOF: 1300, XAF: 1300, EUR: 2.50, GBP: 2.10 } },
        { id: 3, prices: { USD: 4.13, KES: 420, ZAR: 60, NGN: 2800, GHS: 48, EGP: 115, MAD: 35, TND: 11, XOF: 2000, XAF: 2000, EUR: 3.80, GBP: 3.30 } },
        { id: 4, prices: { USD: 7.65, KES: 780, ZAR: 110, NGN: 5200, GHS: 90, EGP: 220, MAD: 65, TND: 21, XOF: 3800, XAF: 3800, EUR: 7.00, GBP: 6.10 } },
        { id: 5, prices: { USD: 4.67, KES: 480, ZAR: 70, NGN: 3200, GHS: 55, EGP: 135, MAD: 40, TND: 13, XOF: 2300, XAF: 2300, EUR: 4.30, GBP: 3.70 } },
        { id: 6, prices: { USD: 3.25, KES: 340, ZAR: 50, NGN: 2200, GHS: 38, EGP: 90, MAD: 28, TND: 9, XOF: 1600, XAF: 1600, EUR: 3.00, GBP: 2.60 } }
      ];

      return Promise.all(bookPrices.map(bp => 
        knex('ticu_items').where('id', bp.id).update({ prices: JSON.stringify(bp.prices) })
      ));
    });
};

exports.down = function(knex) {
  return knex.schema
    .table('ticu_items', function(table) {
      table.dropColumn('prices');
    });
};