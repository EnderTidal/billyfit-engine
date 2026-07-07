// LAST MODIFIED: 2026-05-10 — Brand product search, 40+ known brands, word similarity scoring
// services/openfoodfacts.js — OpenFoodFacts product search for branded food items
// Free API, no auth needed. Best for branded/packaged products.
const https = require('https');

// Known brand keywords to detect branded food queries
const KNOWN_BRANDS = [
  'kirkland', 'quest', 'fairlife', 'chobani', 'fage', 'oikos', 'dannon',
  'clif', 'kind', 'rxbar', 'larabar', 'nature valley', 'fiber one',
  'cheerios', 'kellogg', 'general mills', 'post', 'quaker',
  'oscar mayer', 'tyson', 'perdue', 'hormel', 'jimmy dean',
  'lean cuisine', 'healthy choice', 'stouffer', 'smart ones',
  'atkins', 'premier protein', 'muscle milk', 'optimum nutrition',
  'gatorade', 'powerade', 'body armor', 'celsius',
  'halo top', 'enlightened', 'ben jerry', 'haagen-dazs',
  'oreo', 'chips ahoy', 'ritz', 'triscuit', 'wheat thins',
  'lays', 'doritos', 'cheetos', 'pringles', 'tostitos',
  'coca-cola', 'coke', 'pepsi', 'mountain dew', 'dr pepper',
  'red bull', 'monster', 'bang',
  'starbucks', 'dunkin',
  'mcdonald', 'burger king', 'wendy', 'chick-fil-a', 'subway',
  'chipotle', 'taco bell', 'popeyes', 'five guys',
  'factor', 'freshly', 'daily harvest',
  'costco', 'trader joe', 'whole foods', '365',
  'barilla', 'ragu', 'prego', 'classico',
  'silk', 'almond breeze', 'ripple',
  'sargento', 'kraft', 'velveeta', 'philadelphia',
  'jif', 'skippy', 'peter pan',
  'wonder bread', 'daves killer bread', 'sara lee', 'arnold',
  'mission', 'old el paso', 'la tortilla factory',
  'blue diamond', 'planters', 'emerald',
  'think', 'built bar', 'one bar', 'barebells', 'grenade',
  'ghost', 'dymatize', 'bsn', 'cellucor', 'c4',
  'bob evans', 'eggland', 'land o lakes',
  'crystal light', 'mio', 'liquid iv', 'nuun',
];

/**
 * Check if a food description likely refers to a branded product
 */
function isBrandedFood(query) {
  const lower = query.toLowerCase();
  for (const brand of KNOWN_BRANDS) {
    if (lower.includes(brand)) return true;
  }
  // Check for trademark indicators
  if (/\u00AE|\u2122|brand/i.test(query)) return true;
  return false;
}

/**
 * Calculate similarity between two strings (Jaccard on words)
 */
function wordSimilarity(a, b) {
  const aWords = new Set(a.toLowerCase().split(/\s+/).filter(w => w.length > 1));
  const bWords = new Set(b.toLowerCase().split(/\s+/).filter(w => w.length > 1));
  if (aWords.size === 0 || bWords.size === 0) return 0;
  let intersection = 0;
  for (const w of aWords) {
    if (bWords.has(w)) intersection++;
  }
  const union = new Set([...aWords, ...bWords]).size;
  return union > 0 ? intersection / union : 0;
}

/**
 * Search OpenFoodFacts for a product by name
 * @param {string} query - Product name/description
 * @returns {Promise<Object|null>} - { name, calories, protein, carbs, fat, serving_size, brand, similarity } or null
 */
async function searchProduct(query) {
  const url = 'https://world.openfoodfacts.net/cgi/search.pl?search_terms=' +
    encodeURIComponent(query) + '&search_simple=1&action=process&json=1&page_size=5';

  return new Promise((resolve) => {
    const req = https.request(url, { method: 'GET', timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (!parsed.products || parsed.products.length === 0) {
            console.log('[OpenFoodFacts] No results for "' + query + '"');
            resolve(null);
            return;
          }

          let bestProduct = null;
          let bestSimilarity = 0;

          for (const p of parsed.products) {
            const productName = (p.product_name || '').trim();
            if (!productName) continue;

            const nutrients = p.nutriments || {};
            const cal100 = nutrients['energy-kcal_100g'] || nutrients['energy-kcal_serving'] || 0;
            if (!cal100 && !nutrients['energy-kcal_serving']) continue;

            const fullName = ((p.brands || '') + ' ' + productName).trim();
            const sim = Math.max(
              wordSimilarity(query, productName),
              wordSimilarity(query, fullName)
            );

            if (sim > bestSimilarity) {
              bestSimilarity = sim;

              let cal, prot, carbs, fat, servingLabel;
              if (p.serving_size && nutrients['energy-kcal_serving']) {
                cal = Math.round(nutrients['energy-kcal_serving'] || 0);
                prot = Math.round((nutrients.proteins_serving || 0) * 10) / 10;
                carbs = Math.round((nutrients.carbohydrates_serving || 0) * 10) / 10;
                fat = Math.round((nutrients.fat_serving || 0) * 10) / 10;
                servingLabel = p.serving_size;
              } else {
                const servingG = parseFloat(p.serving_quantity || p.serving_size) || 100;
                const sfactor = servingG / 100;
                cal = Math.round((nutrients['energy-kcal_100g'] || 0) * sfactor);
                prot = Math.round(((nutrients.proteins_100g || 0) * sfactor) * 10) / 10;
                carbs = Math.round(((nutrients.carbohydrates_100g || 0) * sfactor) * 10) / 10;
                fat = Math.round(((nutrients.fat_100g || 0) * sfactor) * 10) / 10;
                servingLabel = p.serving_size || (servingG + 'g');
              }

              bestProduct = {
                name: productName,
                brand: p.brands || '',
                calories: cal,
                protein: prot,
                carbs: carbs,
                fat: fat,
                serving_size: servingLabel,
                similarity: sim,
                source: 'openfoodfacts',
              };
            }
          }

          if (bestProduct && bestSimilarity >= 0.4) {
            console.log('[OpenFoodFacts] Match for "' + query + '": ' +
              (bestProduct.brand ? bestProduct.brand + ' ' : '') + bestProduct.name +
              ' (sim=' + bestSimilarity.toFixed(2) + ') ' +
              bestProduct.calories + 'cal/' + bestProduct.protein + 'g prot per ' + bestProduct.serving_size);
            resolve(bestProduct);
          } else {
            console.log('[OpenFoodFacts] No high-confidence match for "' + query + '"' +
              (bestProduct ? ' (best sim=' + bestSimilarity.toFixed(2) + ')' : ''));
            resolve(null);
          }
        } catch (e) {
          console.error('[OpenFoodFacts] Parse error:', e.message);
          resolve(null);
        }
      });
    });
    req.on('error', (err) => {
      console.error('[OpenFoodFacts] Request error:', err.message);
      resolve(null);
    });
    req.on('timeout', () => {
      console.warn('[OpenFoodFacts] Request timeout for "' + query + '"');
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

module.exports = { searchProduct, isBrandedFood };
