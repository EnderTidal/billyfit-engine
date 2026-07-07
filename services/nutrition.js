// LAST MODIFIED: 2026-05-14 — Sanity floor on API results, OFF per-gram fix, expanded COMMON_FOODS, cache validation
// services/nutrition.js — Nutrition lookup chain: food_corrections -> cache -> OpenFoodFacts -> FatSecret -> USDA -> Edamam
// FIX: USDA returns per-100g. We now convert to per-serving using servingSize (Branded) or standard portions.
// FIX: Filter Energy to KCAL only (nutrientNumber 208) — previously kJ value was overwriting kcal.
// FIX: Removed double quantity extraction — food.js handles quantity, nutrition.js returns per-serving only.
// FIX: Improved match scoring — penalizes extra words, prefers simple whole foods, strips size modifiers.
// FIX: 2026-05-11 — Edamam demoted to last resort. nutrition_cache added. OFF expanded to all queries. CalorieNinjas REMOVED 2026-05-23.
const https = require('https');
const config = require('../config');
const { searchProduct, isBrandedFood } = require('./openfoodfacts');
const { lookupCorrection } = require('./food-corrections');
const db = require('./db');

const USDA_API_KEY = process.env.USDA_API_KEY || 'DEMO_KEY';
const FATSECRET_CLIENT_ID = process.env.FATSECRET_CLIENT_ID;
const FATSECRET_CLIENT_SECRET = process.env.FATSECRET_CLIENT_SECRET;

const EDAMAM_APP_ID = process.env.EDAMAM_APP_ID;
const EDAMAM_APP_KEY = process.env.EDAMAM_APP_KEY;


// Cache FatSecret OAuth token (lasts 24h)
let fsToken = null;
let fsTokenExpiry = 0;

// Common serving weights in grams (when USDA SR Legacy does not provide servingSize)
const COMMON_SERVINGS = {
  'egg': 50, 'banana': 118, 'apple': 182, 'orange': 131,
  'chicken breast': 170, 'rice': 158, 'bread': 30, 'tortilla': 45,
  'yogurt': 170, 'milk': 244, 'cheese': 28, 'butter': 14,
  'protein shake': 355, 'coffee': 237, 'pizza': 107,
  'hamburger': 215, 'big mac': 215, 'hot dog': 98,
  'baby carrots': 85, 'carrots': 61, 'broccoli': 91,
  'donut': 60, 'doughnut': 60, 'muffin': 113, 'bagel': 89, 'croissant': 57, 'brownie': 56,
  'cookie': 16, 'pancake': 38, 'waffle': 33, 'taco': 78, 'burrito': 163, 'brisket': 100,
};

// Words that indicate vague size/container, not part of the food name
const SIZE_WORDS = ['small', 'medium', 'large', 'big', 'huge', 'tiny', 'little',
  'bag', 'bags', 'box', 'boxes', 'pack', 'packs', 'package', 'packages',
  'cup', 'cups', 'bowl', 'bowls', 'plate', 'handful', 'handfuls',
  'piece', 'pieces', 'slice', 'slices', 'serving', 'servings',
  'container', 'can', 'cans', 'bottle', 'bottles', 'jar', 'jars'];

// Size multipliers for vague quantity words
const SIZE_MULTIPLIERS = {
  'small': 0.5,
  'tiny': 0.3,
  'little': 0.5,
  'medium': 1.5,
  'large': 2.0,
  'big': 2.0,
  'huge': 3.0,
};

// Container-specific serving estimates (how many standard servings in a container)
const CONTAINER_SERVINGS = {
  'bag': 2.5,
  'bags': 2.5,
  'box': 3.0,
  'boxes': 3.0,
  'bowl': 2.0,
  'bowls': 2.0,
  'plate': 2.5,
  'handful': 0.5,
  'handfuls': 0.5,
  'can': 2.0,
  'cans': 2.0,
  'bottle': 2.0,
  'bottles': 2.0,
  'container': 2.0,
};

/**
 * Estimate a serving weight in grams for a food when USDA does not provide one.
 * Checks COMMON_SERVINGS first, defaults to 100g.
 */
function estimateServingGrams(foodName) {
  const lower = (foodName || '').toLowerCase();
  for (const [key, grams] of Object.entries(COMMON_SERVINGS)) {
    if (lower.includes(key)) return grams;
  }
  return 100;
}

/**
 * Extract a vague quantity multiplier from the query.
 * E.g., "medium bag of baby carrots" -> { multiplier: 2.5 * 1.5 = 3.75, strippedQuery: "baby carrots" }
 * Returns { multiplier: 1, strippedQuery: query } if no vague size found.
 */
function extractVagueQuantity(query) {
  var lower = query.toLowerCase().trim();
  var multiplier = 1;
  var foundSize = null;
  var foundContainer = null;

  // Check for size words
  for (var size of Object.keys(SIZE_MULTIPLIERS)) {
    if (lower.includes(size)) {
      foundSize = size;
      multiplier = SIZE_MULTIPLIERS[size];
      break;
    }
  }

  // Check for container words
  for (var container of Object.keys(CONTAINER_SERVINGS)) {
    if (lower.includes(container)) {
      foundContainer = container;
      // Container implies multiple servings; size modifies the container
      multiplier = CONTAINER_SERVINGS[container] * (foundSize ? SIZE_MULTIPLIERS[foundSize] : 1);
      break;
    }
  }

  // Strip size/container words and connectors ("of", "a") to get the core food name
  var stripped = lower;
  SIZE_WORDS.forEach(function(w) {
    stripped = stripped.replace(new RegExp('\\b' + w + '\\b', 'gi'), '');
  });
  // Remove "of", "a", "an" connectors left over
  stripped = stripped.replace(/\b(of|a|an)\b/gi, '').replace(/\s+/g, ' ').trim();

  if (foundSize || foundContainer) {
    console.log('[Nutrition] Vague quantity: "' + query + '" -> multiplier=' + multiplier.toFixed(2) + ', food="' + stripped + '"');
  }

  return { multiplier: multiplier, strippedQuery: stripped, hasVagueSize: !!(foundSize || foundContainer) };
}

/**
 * Strip the core food name from a query by removing size/container/connector words.
 */
function stripToFoodName(query) {
  return extractVagueQuantity(query).strippedQuery;
}


// ==================== SANITY VALIDATION ====================
// Minimum plausible calories for a real food serving (not water/celery/tea)
const MINIMUM_CALORIES_PER_SERVING = 10;
// Foods that legitimately have very low calories
const LOW_CAL_FOODS = ['water', 'tea', 'coffee black', 'diet soda', 'celery', 'cucumber', 'lettuce',
  'spinach', 'pickles', 'broth', 'bouillon', 'sparkling water', 'seltzer', 'zero cal', 'sugar free',
  'diet', 'zero sugar', 'pickle'];

/**
 * Check if a nutrition result is plausible.
 * Returns true if the result looks reasonable, false if it is likely garbage.
 */
function isPlausibleResult(query, result) {
  if (!result) return false;
  var cal = result.calories || 0;
  // Check if this is a legitimately low-cal food
  var qLower = (query || '').toLowerCase();
  var isLowCalFood = LOW_CAL_FOODS.some(function(f) { return qLower.includes(f); });
  if (isLowCalFood) return true;
  // A real food serving should have at least 10 calories
  if (cal < MINIMUM_CALORIES_PER_SERVING) {
    console.warn('[Nutrition/Sanity] REJECTED: "' + query + '" returned only ' + cal + ' cal');
    return false;
  }
  return true;
}

/**
 * Normalize OpenFoodFacts results that come back per-gram instead of per-serving.
 * If serving_size is absurdly small (<5g), scale to a standard serving.
 */
function normalizeServingSize(result, query) {
  if (!result) return result;
  var servingLabel = (result.serving_label || result.serving_size || '').toLowerCase().trim();
  var servingGrams = parseFloat(servingLabel) || 0;
  // Detect per-gram or per-tiny-serving data (serving < 5g)
  if (servingGrams > 0 && servingGrams < 5) {
    var estimatedServing = estimateServingGrams(query);
    var scaleFactor = estimatedServing / servingGrams;
    console.log('[Nutrition/Normalize] Scaling "' + (result.name || query) + '" from ' + servingGrams + 'g to ' + estimatedServing + 'g (x' + scaleFactor.toFixed(1) + ')');
    result.calories = Math.round((result.calories || 0) * scaleFactor);
    result.protein_g = Math.round(((result.protein_g || 0) * scaleFactor) * 10) / 10;
    result.carbohydrates_total_g = Math.round(((result.carbohydrates_total_g || 0) * scaleFactor) * 10) / 10;
    result.fat_total_g = Math.round(((result.fat_total_g || 0) * scaleFactor) * 10) / 10;
    result.serving_label = estimatedServing + 'g (estimated)';
    result.serving_grams = estimatedServing;
    result._normalized = true;
  }
  return result;
}
// ==================== NUTRITION CACHE ====================

/**
 * Normalize a query for cache lookup: lowercase, trim, remove trailing 's', collapse whitespace.
 */
function normalizeQuery(query) {
  return (query || '').toLowerCase().trim()
    .replace(/\s+/g, ' ')
    .replace(/s$/, '');  // simple plural strip
}

/**
 * Check the nutrition_cache table for a previously looked-up food.
 * On hit, increments hit_count and updates updated_at.
 * @returns {Array|null} - [{name, calories, protein_g, carbohydrates_total_g, fat_total_g, serving_label, source}] or null
 */
async function checkNutritionCache(query) {
  const normalized = normalizeQuery(query);
  try {
    const row = await db.queryOne(
      'SELECT query_text, calories, protein, carbs, fat, serving_size, source, hit_count FROM nutrition_cache WHERE query_normalized = $1',
      [normalized]
    );
    if (row) {
      // Update hit count + timestamp in background (don't await)
      db.query(
        'UPDATE nutrition_cache SET hit_count = hit_count + 1, updated_at = NOW() WHERE query_normalized = $1',
        [normalized]
      ).catch(() => {});
      console.log('[NutritionCache] HIT for "' + query + '" (hits=' + (row.hit_count + 1) + ', source=' + row.source + ')');
      return [{
        name: row.query_text,
        calories: parseInt(row.calories) || 0,
        protein_g: parseFloat(row.protein) || 0,
        carbohydrates_total_g: parseFloat(row.carbs) || 0,
        fat_total_g: parseFloat(row.fat) || 0,
        serving_label: row.serving_size || '1 serving',
        source: 'cache:' + row.source,
      }];
    }
    return null;
  } catch (err) {
    console.error('[NutritionCache] Lookup error:', err.message);
    return null;
  }
}

/**
 * Save a successful API result to the nutrition_cache.
 * Uses UPSERT — if the same normalized query already exists, update it.
 */
async function saveToNutritionCache(query, result, source) {
  // Never cache results that fail sanity check
  if (!isPlausibleResult(query, result)) {
    console.warn('[NutritionCache] REFUSED to cache implausible result for "' + query + '": ' + (result ? result.calories : 'null') + ' cal from ' + source);
    return;
  }
  const normalized = normalizeQuery(query);
  try {
    await db.query(
      `INSERT INTO nutrition_cache (query_text, query_normalized, calories, protein, carbs, fat, serving_size, source, raw_response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (query_normalized) DO UPDATE SET
         calories = EXCLUDED.calories, protein = EXCLUDED.protein, carbs = EXCLUDED.carbs,
         fat = EXCLUDED.fat, serving_size = EXCLUDED.serving_size, source = EXCLUDED.source,
         hit_count = nutrition_cache.hit_count + 1, updated_at = NOW()`,
      [
        result.name || query,
        normalized,
        result.calories || 0,
        result.protein_g || 0,
        result.carbohydrates_total_g || 0,
        result.fat_total_g || 0,
        result.serving_label || '1 serving',
        source,
        JSON.stringify(result),
      ]
    );
    console.log('[NutritionCache] SAVED "' + query + '" from ' + source);
  } catch (err) {
    console.error('[NutritionCache] Save error:', err.message);
  }
}

// ==================== FATSECRET ====================

/**
 * Get FatSecret OAuth 2.0 bearer token (client credentials grant)
 */
async function getFatSecretToken() {
  if (fsToken && Date.now() < fsTokenExpiry) return fsToken;
  if (!FATSECRET_CLIENT_ID || !FATSECRET_CLIENT_SECRET) return null;

  const auth = Buffer.from(FATSECRET_CLIENT_ID + ':' + FATSECRET_CLIENT_SECRET).toString('base64');
  const postData = 'grant_type=client_credentials&scope=basic';

  return new Promise((resolve, reject) => {
    const req = https.request('https://oauth.fatsecret.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + auth,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.access_token) {
            fsToken = parsed.access_token;
            fsTokenExpiry = Date.now() + (parsed.expires_in - 60) * 1000;
            resolve(fsToken);
          } else {
            reject(new Error('FatSecret auth failed: ' + data));
          }
        } catch (e) {
          reject(new Error('Failed to parse FatSecret token response'));
        }
      });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// ==================== MATCH SCORING ====================

/**
 * Score how well a USDA food description matches the query.
 * Higher score = better match.
 */
function scoreMatch(query, description) {
  var qWords = query.toLowerCase().split(/\s+/).filter(function(w) { return w.length > 1; });
  var dLower = (description || '').toLowerCase();
  var dWords = dLower.split(/[\s,]+/).filter(function(w) { return w.length > 1; });
  var score = 0;

  var queryHits = 0;
  qWords.forEach(function(w) {
    if (dLower.includes(w)) {
      queryHits++;
      score += 10;
    }
  });

  if (dLower.includes(query.toLowerCase())) score += 50;

  var significantWords = qWords.filter(function(w) { return !w.match(/^\d+$/) && w.length > 2; });
  if (significantWords.length > 0) {
    var primaryNoun = significantWords[significantWords.length - 1];
    var descFirstWord = dWords.length > 0 ? dWords[0] : '';
    var nounVariants = [primaryNoun];
    if (primaryNoun.endsWith('s')) nounVariants.push(primaryNoun.slice(0, -1));
    else nounVariants.push(primaryNoun + 's');
    var descHasPrimaryNoun = nounVariants.some(function(v) { return dLower.includes(v); });
    var descStartsWithNoun = nounVariants.some(function(v) { return descFirstWord.includes(v); });
    if (!descHasPrimaryNoun) {
      score -= 30;
    } else if (descStartsWithNoun) {
      score += 15;
    }
  }

  var qLower = query.toLowerCase();
  var extraWords = 0;
  var noiseWords = new Set(['the', 'and', 'with', 'for', 'per', 'all', 'its', 'not', 'grade']);
  dWords.forEach(function(dw) {
    if (!qLower.includes(dw) && !noiseWords.has(dw)) {
      extraWords++;
    }
  });
  score -= extraWords * 8;

  var descHits = 0;
  dWords.forEach(function(dw) {
    if (qLower.includes(dw) || noiseWords.has(dw)) descHits++;
  });
  var reverseOverlap = dWords.length > 0 ? descHits / dWords.length : 0;
  score += Math.round(reverseOverlap * 30);

  var penaltyWords = ['dehydrated', 'powder', 'dried', 'breaded', 'battered', 'imitation',
    'infant', 'mix', 'crackers', 'chips', 'syrup', 'flour', 'steam', 'steamed',
    'creme', 'frosted', 'yule', 'log', 'coated', 'dipped', 'glazed', 'flavored',
    'sweetened', 'seasoned', 'marinated', 'stuffed', 'freeze-dried'];
  penaltyWords.forEach(function(pw) {
    if (dLower.includes(pw) && !qLower.includes(pw)) score -= 15;
  });

  if (description && description.match(/^[A-Z]{3,}/)) score -= 10;

  if (description) {
    if (description.length > 80) score -= 10;
    else if (description.length > 50) score -= 5;
    else if (description.length < 40 && score > 0) score += 8;
  }

  if (qWords.length <= 2) {
    if (dLower.includes('whole') || dLower.includes('raw') || dLower.includes('fresh')) score += 8;
    if (qLower.match(/\beggs?\b/)) {
      if (dLower.includes('egg whole') || dLower.includes('whole, raw') || dLower.match(/^eggs?,/)) score += 20;
      if (dLower.includes('egg white') || dLower.includes('egg yolk')) score -= 10;
      if (dLower.includes('bagel') || dLower.includes('bread') || dLower.includes('noodle')) score -= 25;
    }
    if (query.toLowerCase() === 'banana' || query.toLowerCase() === 'bananas') {
      if (dLower.includes('raw')) score += 15;
    }
    if (query.toLowerCase().includes('chicken breast')) {
      if (dLower.includes('boneless') || dLower.includes('skinless') || dLower.includes('meat only')) score += 15;
      if (dLower.includes('patties') || dLower.includes('nuggets') || dLower.includes('fajita') || dLower.includes('tenders')) score -= 15;
    }
  }

  return score;
}

// ==================== COMMON FOODS ====================

const COMMON_FOODS = {
  'egg': { name: 'Egg, whole, large', cal: 72, protein: 6, carbs: 0, fat: 5, servingG: 50 },
  'eggs': { name: 'Egg, whole, large', cal: 72, protein: 6, carbs: 0, fat: 5, servingG: 50 },
  'chicken breast': { name: 'Chicken breast, boneless, skinless', cal: 165, protein: 31, carbs: 0, fat: 4, servingG: 100 },
  'rice': { name: 'Rice, white, cooked', cal: 130, protein: 3, carbs: 28, fat: 0, servingG: 100 },
  'banana': { name: 'Banana, medium', cal: 105, protein: 1, carbs: 27, fat: 0, servingG: 118 },
  'apple': { name: 'Apple, medium', cal: 95, protein: 0, carbs: 25, fat: 0, servingG: 182 },
  'bread': { name: 'Bread, white, 1 slice', cal: 79, protein: 3, carbs: 15, fat: 1, servingG: 30 },
  'toast': { name: 'Toast, white, 1 slice', cal: 79, protein: 3, carbs: 15, fat: 1, servingG: 30 },
  'avocado': { name: 'Avocado, medium', cal: 240, protein: 3, carbs: 13, fat: 22, servingG: 150 },
  'milk': { name: 'Milk, whole, 1 cup', cal: 149, protein: 8, carbs: 12, fat: 8, servingG: 244 },
  'oatmeal': { name: 'Oatmeal, cooked, 1 cup', cal: 154, protein: 6, carbs: 27, fat: 3, servingG: 234 },
  'salmon': { name: 'Salmon, cooked, 3 oz', cal: 177, protein: 25, carbs: 0, fat: 8, servingG: 85 },
  'ground turkey': { name: 'Ground turkey, cooked', cal: 170, protein: 21, carbs: 0, fat: 9, servingG: 100 },
  'ground beef': { name: 'Ground beef, 85% lean, cooked', cal: 218, protein: 24, carbs: 0, fat: 13, servingG: 100 },
  'sweet potato': { name: 'Sweet potato, baked, medium', cal: 103, protein: 2, carbs: 24, fat: 0, servingG: 114 },
  'potato': { name: 'Potato, baked, medium', cal: 161, protein: 4, carbs: 37, fat: 0, servingG: 173 },
  'broccoli': { name: 'Broccoli, cooked, 1 cup', cal: 55, protein: 4, carbs: 11, fat: 1, servingG: 156 },
  'greek yogurt': { name: 'Greek yogurt, plain, nonfat, 1 cup', cal: 100, protein: 17, carbs: 6, fat: 1, servingG: 227 },
  'peanut butter': { name: 'Peanut butter, 2 tbsp', cal: 188, protein: 8, carbs: 6, fat: 16, servingG: 32 },
  'cheese': { name: 'Cheddar cheese, 1 oz', cal: 113, protein: 7, carbs: 0, fat: 9, servingG: 28 },
  'donut': { name: 'Donut, glazed', cal: 269, protein: 4, carbs: 31, fat: 15, servingG: 60 },
  'doughnut': { name: 'Doughnut, glazed', cal: 269, protein: 4, carbs: 31, fat: 15, servingG: 60 },
  'donuts': { name: 'Donut, glazed', cal: 269, protein: 4, carbs: 31, fat: 15, servingG: 60 },
  'bagel': { name: 'Bagel, plain', cal: 245, protein: 10, carbs: 48, fat: 1, servingG: 89 },
  'muffin': { name: 'Muffin, blueberry', cal: 340, protein: 6, carbs: 51, fat: 13, servingG: 113 },
  'cookie': { name: 'Cookie, chocolate chip', cal: 78, protein: 1, carbs: 9, fat: 5, servingG: 16 },
  'brownie': { name: 'Brownie, chocolate', cal: 227, protein: 3, carbs: 36, fat: 9, servingG: 56 },
  'pancake': { name: 'Pancake, plain', cal: 86, protein: 2, carbs: 11, fat: 4, servingG: 38 },
  'waffle': { name: 'Waffle, plain', cal: 82, protein: 2, carbs: 10, fat: 3, servingG: 33 },
  'croissant': { name: 'Croissant, butter', cal: 231, protein: 5, carbs: 26, fat: 12, servingG: 57 },
  'taco': { name: 'Taco, beef', cal: 156, protein: 9, carbs: 14, fat: 7, servingG: 78 },
  'burrito': { name: 'Burrito, bean and cheese', cal: 290, protein: 12, carbs: 38, fat: 10, servingG: 163 },
  'french fries': { name: 'French fries, medium serving', cal: 365, protein: 4, carbs: 48, fat: 17, servingG: 117 },
  'fries': { name: 'French fries, medium serving', cal: 365, protein: 4, carbs: 48, fat: 17, servingG: 117 },
  'ice cream': { name: 'Ice cream, vanilla', cal: 137, protein: 2, carbs: 16, fat: 7, servingG: 66 },
  'pasta': { name: 'Pasta, cooked', cal: 131, protein: 5, carbs: 25, fat: 1, servingG: 100 },
  'steak': { name: 'Steak, beef, cooked', cal: 271, protein: 26, carbs: 0, fat: 18, servingG: 100 },
  'bacon': { name: 'Bacon, cooked, 3 slices', cal: 129, protein: 9, carbs: 0, fat: 10, servingG: 24 },
  'sausage': { name: 'Sausage, pork, 1 link', cal: 82, protein: 4, carbs: 0, fat: 7, servingG: 25 },
  'brisket': { name: 'Beef brisket, cooked', cal: 246, protein: 28, carbs: 0, fat: 14, servingG: 100 },
};

// ==================== MAIN LOOKUP ====================

async function lookupNutrition(query) {
  // Step 0: Check common foods lookup (skip API for top 20 foods)
  var queryLower = query.toLowerCase().trim();
  var cfCheck = queryLower.replace(/^\d+\.?\d*\s*/, '').trim();
  if (COMMON_FOODS[cfCheck]) {
    var cf = COMMON_FOODS[cfCheck];
    console.log('[Nutrition] Common food match: "' + cfCheck + '" -> ' + cf.name + ' (' + cf.cal + ' cal)');
    return [{ name: cf.name, calories: cf.cal, protein_g: cf.protein, carbohydrates_total_g: cf.carbs, fat_total_g: cf.fat, serving_grams: cf.servingG, serving_label: '1 serving', source: 'common_foods' }];
  }

  // Step 0b: Check food corrections cache (user-verified values)
  try {
    var correction = await lookupCorrection(cfCheck);
    if (correction) {
      return [{ name: correction.food_name, calories: correction.cal, protein_g: correction.protein, carbohydrates_total_g: correction.carbs, fat_total_g: correction.fat, serving_grams: 100, serving_label: '1 serving', source: 'user_correction' }];
    }
  } catch (corrErr) {
    console.error('[Nutrition] Correction lookup failed:', corrErr.message);
  }

  // Step 0c: Check nutrition_cache (previously looked-up results)
  try {
    var cached = await checkNutritionCache(cfCheck);
    if (cached) return cached;
  } catch (cacheErr) {
    console.error('[Nutrition] Cache lookup failed:', cacheErr.message);
  }

  // Step 0d: For branded products, try OpenFoodFacts FIRST
  if (isBrandedFood(query)) {
    try {
      var offResult = await searchProduct(query);
      if (offResult && offResult.similarity >= 0.5) {
        var offFormatted = { name: (offResult.brand ? offResult.brand + ' ' : '') + offResult.name, calories: offResult.calories, protein_g: offResult.protein, carbohydrates_total_g: offResult.carbs, fat_total_g: offResult.fat, serving_grams: 100, serving_label: offResult.serving_size || '1 serving', source: 'openfoodfacts' };
        // Cache the result
        saveToNutritionCache(cfCheck, offFormatted, 'openfoodfacts');
        return [offFormatted];
      }
    } catch (offErr) {
      console.error('[Nutrition] OpenFoodFacts lookup failed:', offErr.message);
    }
  }

  // Step 1: Strip trailing weight units (e.g. "chicken breast 8oz" -> "chicken breast", weightGrams=227)
  var weightMultiplier = 1;
  var cleanQuery = query;
  var weightMatch = query.match(/^(.+?)\s+(\d+\.?\d*)\s*(oz|ounce|ounces|g|gram|grams|lb|lbs|pound|pounds)\s*$/i);
  if (weightMatch) {
    cleanQuery = weightMatch[1].trim();
    var amt = parseFloat(weightMatch[2]);
    var unit = weightMatch[3].toLowerCase();
    var actualGrams = amt;
    if (unit === 'oz' || unit === 'ounce' || unit === 'ounces') actualGrams = amt * 28.35;
    else if (unit === 'lb' || unit === 'lbs' || unit === 'pound' || unit === 'pounds') actualGrams = amt * 453.6;
    weightMultiplier = actualGrams;
    console.log('[Nutrition] Stripped weight from query: "' + query + '" -> "' + cleanQuery + '" (' + actualGrams + 'g)');
  }

  // Step 2: Extract vague quantity (medium bag, large, small, etc.)
  var vagueInfo = extractVagueQuantity(cleanQuery);
  var vagueMultiplier = vagueInfo.multiplier;
  var foodQuery = vagueInfo.hasVagueSize ? vagueInfo.strippedQuery : cleanQuery;

  // Step 3: Search APIs with the food query (NEW ORDER: OFF -> FatSecret -> USDA -> Edamam)
  var chosen = await searchAndPickBest(foodQuery);

  // Step 4: If match quality is poor, try the stripped food name
  if (chosen && chosen.length > 0) {
    var qWords = foodQuery.toLowerCase().split(/\s+/).filter(function(w) { return w.length > 2; });
    var queryHits = 0;
    qWords.forEach(function(w) { if (chosen[0].name.toLowerCase().includes(w)) queryHits++; });
    var overlap = qWords.length > 0 ? queryHits / qWords.length : 0;

    if (overlap < 0.5 && foodQuery !== stripToFoodName(foodQuery)) {
      var strippedFood = stripToFoodName(foodQuery);
      console.log('[Nutrition] Poor match (overlap=' + overlap.toFixed(2) + '), retrying with stripped query: "' + strippedFood + '"');
      var retryResult = await searchAndPickBest(strippedFood);
      if (retryResult && retryResult.length > 0) {
        var bestScore = scoreMatch(foodQuery, chosen[0].name);
        var retryScore = scoreMatch(strippedFood, retryResult[0].name);
        if (retryScore > bestScore) {
          chosen = retryResult;
          console.log('[Nutrition] Stripped query gave better result: "' + retryResult[0].name + '" (score=' + retryScore + ')');
        }
      }
    }
  } else if (!chosen || chosen.length === 0) {
    var strippedFood = stripToFoodName(foodQuery);
    if (strippedFood !== foodQuery) {
      console.log('[Nutrition] No results for "' + foodQuery + '", trying stripped: "' + strippedFood + '"');
      chosen = await searchAndPickBest(strippedFood);
    }
  }

  // Step 5: Apply weight multiplier if user specified a weight (e.g. "8oz")
  if (chosen && chosen.length > 0 && weightMatch) {
    var servGrams = chosen[0].serving_grams || 100;
    var mult = weightMultiplier / servGrams;
    chosen[0].calories = Math.round(chosen[0].calories * mult);
    chosen[0].protein_g = Math.round(chosen[0].protein_g * mult * 10) / 10;
    chosen[0].carbohydrates_total_g = Math.round(chosen[0].carbohydrates_total_g * mult * 10) / 10;
    chosen[0].fat_total_g = Math.round(chosen[0].fat_total_g * mult * 10) / 10;
    chosen[0].serving_label = weightMatch[2] + weightMatch[3];
    console.log('[Nutrition] Applied weight multiplier: ' + servGrams + 'g serving x' + mult.toFixed(2) + ' = ' + chosen[0].calories + 'cal');
  }

  // Step 6: Apply vague quantity multiplier (e.g. "medium bag" = ~3.75 servings)
  if (chosen && chosen.length > 0 && vagueMultiplier !== 1) {
    chosen[0].calories = Math.round(chosen[0].calories * vagueMultiplier);
    chosen[0].protein_g = Math.round(chosen[0].protein_g * vagueMultiplier * 10) / 10;
    chosen[0].carbohydrates_total_g = Math.round(chosen[0].carbohydrates_total_g * vagueMultiplier * 10) / 10;
    chosen[0].fat_total_g = Math.round(chosen[0].fat_total_g * vagueMultiplier * 10) / 10;
    chosen[0].serving_label = query;
    console.log('[Nutrition] Applied vague quantity multiplier: x' + vagueMultiplier.toFixed(2) + ' = ' + chosen[0].calories + 'cal');
  }

  // Cache the final result for future lookups (only cache the pre-multiplier base food)
  if (chosen && chosen.length > 0 && !weightMatch && vagueMultiplier === 1) {
    var cacheSource = chosen[0].source || 'unknown';
    saveToNutritionCache(cfCheck, chosen[0], cacheSource);
  }

  return chosen || [];
}

// ==================== SEARCH AND PICK BEST ====================

/**
 * NEW ORDER: OpenFoodFacts (all) -> FatSecret -> USDA -> Edamam (last resort)
 * Returns top 3 results sorted by match score.
 */
async function searchAndPickBest(query) {
  var allResults = [];

  // --- Step 0: Try OpenFoodFacts for ALL queries (free, unlimited) ---
  try {
    var offResult = await searchProduct(query);
    if (offResult && offResult.similarity >= 0.5) {
      var offCandidate = {
        name: (offResult.brand ? offResult.brand + ' ' : '') + offResult.name,
        calories: offResult.calories,
        protein_g: offResult.protein,
        carbohydrates_total_g: offResult.carbs,
        fat_total_g: offResult.fat,
        serving_label: offResult.serving_size || '1 serving',
        serving_grams: parseFloat(offResult.serving_size) || 100,
        _source: 'OpenFoodFacts',
        _origSource: 'openfoodfacts',
      };
      // Normalize if the serving size is absurdly small (per-gram data)
      offCandidate = normalizeServingSize(offCandidate, query);
      // Only add if it passes sanity check after normalization
      if (isPlausibleResult(query, offCandidate)) {
        allResults.push(offCandidate);
        console.log('[Nutrition] OpenFoodFacts candidate for "' + query + '" (sim=' + offResult.similarity.toFixed(2) + '): ' + offCandidate.calories + 'cal/' + offCandidate.serving_label);
      } else {
        console.warn('[Nutrition] OpenFoodFacts REJECTED for "' + query + '": ' + offCandidate.calories + 'cal per ' + offCandidate.serving_label + ' (implausible)');
      }
    }
  } catch (offErr) {
    console.error('[Nutrition] OpenFoodFacts search failed:', offErr.message);
  }

  // --- Step 1: Try FatSecret (best for branded/packaged foods) ---
  try {
    var fsResults = await lookupFatSecret(query);
    if (fsResults && fsResults.length > 0) {
      fsResults.forEach(function(r) { r._source = 'FatSecret'; r._origSource = 'fatsecret'; allResults.push(r); });
      console.log('[Nutrition] FatSecret returned ' + fsResults.length + ' results for "' + query + '"');
    }
  } catch (err) {
    console.error('[Nutrition] FatSecret lookup failed:', err.message);
  }

  // --- Step 2: Check if we already have a strong match ---
  var needMore = true;
  if (allResults.length > 0) {
    var topResult = allResults[0];
    topResult._score = scoreMatch(query, topResult.name);
    if (topResult._score >= 40) {
      needMore = false;
      console.log('[Nutrition] Strong match from ' + topResult._source + ': "' + topResult.name + '" scored ' + topResult._score + ' — skipping remaining APIs');
    }
  }

  // --- Step 3: Try USDA (free, 1K/hr) ---
  if (needMore) {
    var brandedResult = null, srResult = null;
    try {
      brandedResult = await lookupUSDA(query, 'Branded');
    } catch (err) {
      console.error('[Nutrition] USDA Branded lookup failed:', err.message);
    }
    try {
      srResult = await lookupUSDA(query, 'SR Legacy,Foundation');
    } catch (err) {
      console.error('[Nutrition] USDA SR Legacy lookup failed:', err.message);
    }
    if (brandedResult) {
      brandedResult.forEach(function(r) { r._source = 'Branded'; r._origSource = 'usda_branded'; allResults.push(r); });
    }
    if (srResult) {
      srResult.forEach(function(r) { r._source = 'SR Legacy'; r._origSource = 'usda_sr'; allResults.push(r); });
    }
  }

  // --- Step 4: Edamam as LAST RESORT (near API limit) ---
  if (allResults.length === 0 || (allResults.length > 0 && allResults.every(function(r) { return (r._score || scoreMatch(query, r.name)) < 20; }))) {
    console.log('[Nutrition] All free APIs returned poor results for "' + query + '" — trying Edamam as last resort');
    try {
      var edamamResults = await lookupEdamam(query);
      if (edamamResults && edamamResults.length > 0) {
        if (edamamResults[0].source === 'edamam') {
          // Edamam parsed results are high-confidence
          console.log('[Nutrition] Edamam parsed match for "' + query + '" (last resort)');
          edamamResults[0]._origSource = 'edamam';
          return edamamResults;
        }
        edamamResults.forEach(function(r) { r._source = 'Edamam'; r._origSource = 'edamam'; allResults.push(r); });
      }
    } catch (err) {
      console.error('[Nutrition] Edamam lookup failed:', err.message);
    }
  }

  if (allResults.length === 0) return [];

  // Filter out implausible results before scoring
  allResults = allResults.filter(function(r) {
    if (!isPlausibleResult(query, r)) {
      console.warn('[Nutrition] Filtering out implausible: "' + r.name + '" (' + r._source + ') ' + (r.calories || 0) + 'cal');
      return false;
    }
    return true;
  });

  if (allResults.length === 0) return [];

  // Score and sort all results
  allResults.forEach(function(r) {
    if (!r._score) r._score = scoreMatch(query, r.name);
    if (r._source === 'SR Legacy') r._score += 5;
    if (r._source === 'FatSecret') r._score += 3;
  });
  allResults.sort(function(a, b) { return b._score - a._score; });

  console.log('[Nutrition] All candidates for "' + query + '": ' +
    allResults.slice(0, 6).map(function(r) { return '"' + r.name.substring(0, 50) + '"(' + r._source + ',' + r._score + ')'; }).join(', '));

  // Return top 3 - preserve source for cache tracking
  var top3 = allResults.slice(0, 3);
  top3.forEach(function(r) {
    r.source = r._origSource || r.source || 'unknown';
    delete r._source; delete r._score; delete r._origSource;
  });
  return top3;
}


// ==================== EDAMAM (LAST RESORT) ====================

/**
 * Edamam Food Database API -- single ingredient parser
 * Now used ONLY as last resort when all free APIs fail.
 */
async function lookupEdamam(query) {
  if (!EDAMAM_APP_ID || !EDAMAM_APP_KEY) return [];

  console.log('[Nutrition] WARNING: Falling back to Edamam API for "' + query + '" — monitor usage');

  const url = 'https://api.edamam.com/api/food-database/v2/parser?app_id=' + EDAMAM_APP_ID +
    '&app_key=' + EDAMAM_APP_KEY + '&ingr=' + encodeURIComponent(query) + '&nutrition-type=logging';

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);

          if (parsed.parsed && parsed.parsed.length > 0) {
            const p = parsed.parsed[0];
            const nutrients = p.food && p.food.nutrients || {};
            const quantity = p.quantity || 1;
            const measureWeight = (p.measure && p.measure.weight) || 100;
            const totalWeight = quantity * measureWeight;

            const cal = Math.round((nutrients.ENERC_KCAL || 0) / 100 * totalWeight);
            const prot = Math.round(((nutrients.PROCNT || 0) / 100 * totalWeight) * 10) / 10;
            const carbs = Math.round(((nutrients.CHOCDF || 0) / 100 * totalWeight) * 10) / 10;
            const fat = Math.round(((nutrients.FAT || 0) / 100 * totalWeight) * 10) / 10;

            const label = p.food.label || query;
            const measureLabel = p.measure && p.measure.label || 'serving';
            const servingLabel = quantity > 1 ? quantity + ' x ' + measureLabel : '1 ' + measureLabel;

            console.log('[Nutrition] Edamam parsed: "' + query + '" -> ' + label +
              ' (' + quantity + 'x' + measureWeight + 'g=' + totalWeight + 'g) ' + cal + 'cal ' + prot + 'g prot');

            resolve([{
              name: label,
              calories: cal,
              protein_g: prot,
              carbohydrates_total_g: carbs,
              fat_total_g: fat,
              serving_label: servingLabel,
              serving_grams: totalWeight,
              source: 'edamam',
            }]);
            return;
          }

          if (parsed.hints && parsed.hints.length > 0) {
            const h = parsed.hints[0];
            const nutrients = h.food && h.food.nutrients || {};

            const SERVING_LABELS = ['serving', 'whole', 'piece', 'tortilla', 'slice', 'patty', 'link', 'bar', 'packet', 'pouch', 'cup', 'tablespoon', 'tbsp'];
            let servingG = 100;
            let servingLabel = '100g';
            let foundServing = false;

            if (h.measures && h.measures.length > 0) {
              for (const m of h.measures) {
                if (m.weight && m.weight > 0 && SERVING_LABELS.includes((m.label || '').toLowerCase())) {
                  servingG = m.weight;
                  servingLabel = '1 ' + m.label.toLowerCase();
                  foundServing = true;
                  break;
                }
              }
              if (!foundServing && h.food && h.food.servingSizes && h.food.servingSizes.length > 0) {
                const ss = h.food.servingSizes[0];
                if (ss.quantity && ss.quantity > 0) {
                  servingG = ss.quantity;
                  servingLabel = servingG + 'g serving';
                  foundServing = true;
                }
              }
              if (!foundServing) {
                const SKIP_LABELS = ['gram', 'ounce', 'pound', 'kilogram'];
                for (const m of h.measures) {
                  if (m.weight && m.weight > 0 && !SKIP_LABELS.includes((m.label || '').toLowerCase())) {
                    servingG = m.weight;
                    servingLabel = '1 ' + m.label.toLowerCase();
                    foundServing = true;
                    break;
                  }
                }
              }
            }

            const factor = servingG / 100;
            const cal = Math.round((nutrients.ENERC_KCAL || 0) * factor);
            const prot = Math.round(((nutrients.PROCNT || 0) * factor) * 10) / 10;
            const carbs = Math.round(((nutrients.CHOCDF || 0) * factor) * 10) / 10;
            const fat = Math.round(((nutrients.FAT || 0) * factor) * 10) / 10;

            const label = h.food.label || query;
            console.log('[Nutrition] Edamam hint: "' + query + '" -> ' + label + ' (' + servingG + 'g ' + servingLabel + ') ' + cal + 'cal' + (foundServing ? ' [serving from measures]' : ' [default 100g]'));

            resolve([{
              name: label,
              calories: cal,
              protein_g: prot,
              carbohydrates_total_g: carbs,
              fat_total_g: fat,
              serving_label: servingLabel,
              serving_grams: servingG,
              source: 'edamam_hint',
            }]);
            return;
          }

          console.log('[Nutrition] Edamam returned no results for "' + query + '"');
          resolve([]);
        } catch (e) {
          console.error('[Nutrition] Edamam parse error:', e.message);
          resolve([]);
        }
      });
    });
    req.on('error', (err) => {
      console.error('[Nutrition] Edamam request error:', err.message);
      resolve([]);
    });
    req.end();
  });
}

// ==================== FATSECRET LOOKUP ====================

/**
 * FatSecret food search — returns up to 5 results with nutrition per serving.
 */
async function lookupFatSecret(query) {
  const token = await getFatSecretToken();
  if (!token) return [];

  const url = 'https://platform.fatsecret.com/rest/foods/search/v1?search_expression=' + encodeURIComponent(query) + '&format=json&max_results=5';

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + token },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const foods = parsed && parsed.foods && parsed.foods.food;
          if (!foods) { resolve([]); return; }

          const foodList = Array.isArray(foods) ? foods : [foods];
          const results = foodList.map(food => {
            const desc = food.food_description || '';
            const calMatch = desc.match(/Calories:\s*([\d.]+)/i);
            const fatMatch = desc.match(/Fat:\s*([\d.]+)/i);
            const carbMatch = desc.match(/Carbs:\s*([\d.]+)/i);
            const protMatch = desc.match(/Protein:\s*([\d.]+)/i);
            const servingPart = desc.split(' - ')[0] || 'Per serving';

            return {
              name: food.food_name || query,
              calories: Math.round(parseFloat((calMatch && calMatch[1]) || '0')),
              protein_g: Math.round(parseFloat((protMatch && protMatch[1]) || '0') * 10) / 10,
              carbohydrates_total_g: Math.round(parseFloat((carbMatch && carbMatch[1]) || '0') * 10) / 10,
              fat_total_g: Math.round(parseFloat((fatMatch && fatMatch[1]) || '0') * 10) / 10,
              serving_label: servingPart,
            };
          });

          results.forEach(r => { r._fsScore = scoreMatch(query, r.name); });
          results.sort((a, b) => b._fsScore - a._fsScore);
          console.log('[Nutrition] FatSecret candidates: ' + results.map(r => '"' + r.name.substring(0, 40) + '"(' + r._fsScore + ')').join(', '));
          results.forEach(r => { delete r._fsScore; });

          resolve(results);
        } catch (e) {
          reject(new Error('Failed to parse FatSecret response'));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ==================== USDA LOOKUP ====================

/**
 * USDA FoodData Central search
 */
async function lookupUSDA(query, dataType) {
  var encodedDataType = encodeURIComponent(dataType);
  var url = 'https://api.nal.usda.gov/fdc/v1/foods/search?api_key=' + USDA_API_KEY + '&query=' + encodeURIComponent(query) + '&pageSize=10&dataType=' + encodedDataType;

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (!parsed.foods || parsed.foods.length === 0) { resolve([]); return; }

          var scored = parsed.foods.map(function(f) {
            return { food: f, score: scoreMatch(query, f.description) };
          });
          scored.sort(function(a, b) { return b.score - a.score; });

          console.log('[Nutrition] USDA ' + dataType + ' top matches for "' + query + '": ' +
            scored.slice(0, 5).map(function(s) { return '"' + (s.food.description || '').substring(0, 50) + '"(' + s.score + ')'; }).join(', '));

          var results = scored.slice(0, 5).map(function(s) {
            var food = s.food;

            var calPer100g = 0, protPer100g = 0, carbPer100g = 0, fatPer100g = 0;
            (food.foodNutrients || []).forEach(function(n) {
              if (n.nutrientName === 'Energy' && (n.unitName === 'KCAL' || n.nutrientNumber === '208')) {
                calPer100g = n.value || 0;
              } else if (n.nutrientName === 'Protein') {
                protPer100g = n.value || 0;
              } else if (n.nutrientName === 'Carbohydrate, by difference') {
                carbPer100g = n.value || 0;
              } else if (n.nutrientName === 'Total lipid (fat)') {
                fatPer100g = n.value || 0;
              }
            });

            var servingGrams = 100;
            if (food.servingSize) {
              servingGrams = parseFloat(food.servingSize) || 100;
            } else {
              servingGrams = estimateServingGrams(food.description || query);
            }

            var factor = servingGrams / 100;
            var servingLabel = food.householdServingFullText || (servingGrams + 'g');

            return {
              name: food.description || query,
              calories: Math.round(calPer100g * factor),
              protein_g: Math.round(protPer100g * factor * 10) / 10,
              carbohydrates_total_g: Math.round(carbPer100g * factor * 10) / 10,
              fat_total_g: Math.round(fatPer100g * factor * 10) / 10,
              serving_label: servingLabel,
              serving_grams: servingGrams,
            };
          });

          resolve(results);
        } catch (e) {
          reject(new Error('Failed to parse USDA response: ' + e.message));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ==================== BARCODE LOOKUPS ====================

async function lookupBarcode(barcode) {
  var url = 'https://world.openfoodfacts.org/api/v0/product/' + encodeURIComponent(barcode) + '.json';

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.status === 1 && parsed.product) {
            const p = parsed.product;
            const nutrients = p.nutriments || {};
            resolve({
              name: p.product_name || 'Unknown',
              brand: p.brands || '',
              calories: Math.round(nutrients['energy-kcal_100g'] || 0),
              protein: Math.round(nutrients.proteins_100g || 0),
              carbs: Math.round(nutrients.carbohydrates_100g || 0),
              fat: Math.round(nutrients.fat_100g || 0),
              serving_size: p.serving_size || '100g',
            });
          } else {
            resolve(null);
          }
        } catch (e) {
          reject(new Error('Failed to parse OpenFoodFacts response'));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function lookupBarcodeUPC(barcode) {
  var url = 'https://api.upcitemdb.com/prod/trial/lookup?upc=' + encodeURIComponent(barcode);

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers: { 'Accept': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.code === 'OK' && parsed.items && parsed.items.length > 0) {
            const item = parsed.items[0];
            resolve({
              name: item.title || 'Unknown',
              brand: item.brand || '',
              calories: 0,
              protein: 0,
              carbs: 0,
              fat: 0,
              serving_size: 'see label',
              source: 'upcitemdb',
              description: item.description || '',
            });
          } else {
            resolve(null);
          }
        } catch (e) {
          console.error('[Nutrition] UPC Item DB parse error:', e.message);
          resolve(null);
        }
      });
    });
    req.on('error', (err) => {
      console.error('[Nutrition] UPC Item DB request error:', err.message);
      resolve(null);
    });
    req.end();
  });
}

// ==================== BATCH LOOKUP (Edamam Nutrition Analysis) ====================

const EDAMAM_NUTRITION_APP_ID = process.env.EDAMAM_NUTRITION_APP_ID;
const EDAMAM_NUTRITION_APP_KEY = process.env.EDAMAM_NUTRITION_APP_KEY;

/**
 * Batch nutrition lookup via Edamam Nutrition Analysis API.
 * This uses SEPARATE credentials/quota from the Food Database API.
 * Still used for batch photo processing — harder to replace.
 */
async function lookupNutritionBatch(ingredients) {
  if (!EDAMAM_NUTRITION_APP_ID || !EDAMAM_NUTRITION_APP_KEY) {
    throw new Error('Edamam Nutrition Analysis credentials not configured');
  }
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    return [];
  }

  const postBody = JSON.stringify({ ingr: ingredients });
  const url = '/api/nutrition-details?app_id=' + EDAMAM_NUTRITION_APP_ID + '&app_key=' + EDAMAM_NUTRITION_APP_KEY;

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.edamam.com',
      path: url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postBody),
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            console.error('[NutritionBatch] API returned ' + res.statusCode + ':', data.substring(0, 300));
            reject(new Error('Edamam Nutrition Analysis returned ' + res.statusCode));
            return;
          }
          const parsed = JSON.parse(data);
          const apiIngredients = parsed.ingredients || [];
          const results = [];

          for (let i = 0; i < ingredients.length; i++) {
            const ingr = apiIngredients[i];
            if (ingr && ingr.parsed && ingr.parsed.length > 0) {
              const p = ingr.parsed[0];
              const nutrients = p.nutrients || {};
              results.push({
                name: ingredients[i],
                calories: Math.round((nutrients.ENERC_KCAL && nutrients.ENERC_KCAL.quantity) || 0),
                protein: Math.round(((nutrients.PROCNT && nutrients.PROCNT.quantity) || 0) * 10) / 10,
                carbs: Math.round(((nutrients.CHOCDF && nutrients.CHOCDF.quantity) || 0) * 10) / 10,
                fat: Math.round(((nutrients.FAT && nutrients.FAT.quantity) || 0) * 10) / 10,
                parsed: true,
              });
            } else {
              console.warn('[NutritionBatch] Failed to parse ingredient: "' + ingredients[i] + '"');
              results.push({
                name: ingredients[i],
                calories: 0,
                protein: 0,
                carbs: 0,
                fat: 0,
                parsed: false,
              });
            }
          }

          console.log('[NutritionBatch] Resolved ' + results.filter(r => r.parsed).length + '/' + ingredients.length + ' ingredients');
          resolve(results);
        } catch (e) {
          console.error('[NutritionBatch] Parse error:', e.message);
          reject(new Error('Failed to parse Nutrition Analysis response: ' + e.message));
        }
      });
    });
    req.on('error', (err) => {
      console.error('[NutritionBatch] Request error:', err.message);
      reject(err);
    });
    req.write(postBody);
    req.end();
  });
}

module.exports = { lookupNutrition, lookupNutritionBatch, lookupBarcode, lookupBarcodeUPC, isBrandedFood };
