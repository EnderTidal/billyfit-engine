// LAST MODIFIED: 2026-05-14 — Full refactor: vision-first + sanity check runs on ALL items (not just multi-item)
// DESIGN VERSION: v5 (May 14, 2026)
// Implements: 4-stage photo pipeline, ALWAYS vision-first, caption merges with vision, clean fallback chain
// Architecture: Photo -> Vision (always) -> Caption merge -> Nutrition lookup -> Sanity check
// Last reviewed: 2026-05-14
// handlers/food-pipeline.js — 4-stage photo food pipeline
// Stage 1: INTAKE — download photo, ALWAYS run Vision triage, collect all signals
// Stage 2: ORCHESTRATOR — merge vision + caption, decide strategy
// Stage 3: DETERMINISTIC — nutrition lookup + math
// Stage 4: SANITY CHECK — Haiku reviews numbers

const db = require('../services/db');
const { callClaudeVision, callHaiku, callSonnet } = require('../services/claude');
const { lookupBarcode, lookupBarcodeUPC, lookupNutrition, lookupNutritionBatch } = require('../services/nutrition');
const config = require('../config');

const MAX_ITEMS = 10;

// Helper: check if a caption alone has enough food info to be processed without vision
function isCaptionSelfSufficient(caption) {
  if (!caption || caption.length < 5) return false;
  // Must mention actual food names, not just reference words like "this" or "these"
  var foodNames = /\b(egg|chicken|rice|toast|protein|shake|salad|burger|pizza|sandwich|fruit|yogurt|oatmeal|coffee|milk|cheese|bread|pasta|steak|fish|salmon|shrimp|taco|burrito|wrap|bowl|soup|cereal|bagel|muffin|pancake|waffle|smoothie|bar|chips|fries|donut|doughnut|cookie|cake|pie|brownie|ice cream|granola|avocado|banana|apple|orange|peanut butter|almond|brisket|pork|beef|turkey|ham|sausage|bacon|factor|fairlife|kodiak|monster|oats|broccoli|vegetables?|corn|beans|potato|sweet potato|noodle|ramen|sushi)\b/i;
  // Reference words alone are NOT sufficient — "I ate one of these" needs vision
  var referenceOnly = /^[\w\s]*(this|these|that|those|it|them|one of|some of)\s*$/i;
  return foodNames.test(caption) && !referenceOnly.test(caption);
}

// ============================================================
// STAGE 1: INTAKE — Download photo, ALWAYS run Vision triage, collect all signals
// Vision is the primary source of truth for photos. Never skip it.
// ============================================================
async function stageIntake(incoming) {
  const result = {
    hasPhoto: true,
    photoBuffer: null,
    caption: incoming.body || '',
    visionTriage: null,
    visionCategory: null, // 'BARCODE' | 'LABEL' | 'FOOD' | 'OTHER'
    barcodeNumber: null,
    labelNumbers: null,
    foodDescription: null,
    otherDescription: null,
    error: null,
  };

  try {
    // Download photo from Telegram
    const telegramChannel = require('../channels/telegram');
    const tgBot = telegramChannel.bot();
    if (!tgBot || !incoming.mediaFileId) {
      result.error = 'no_photo';
      return result;
    }

    const fileInfo = await tgBot.getFile(incoming.mediaFileId);
    const fileUrl = 'https://api.telegram.org/file/bot' + config.telegram.botToken + '/' + fileInfo.file_path;
    const https = require('https');
    result.photoBuffer = await new Promise((resolve, reject) => {
      https.get(fileUrl, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
    });
  } catch (err) {
    console.error('[Pipeline/Intake] Photo download failed:', err.message);
    result.error = 'photo_download_failed';
    return result;
  }

  // ALWAYS run Vision triage — this is the core of the pipeline
  try {
    // Include caption context in the vision prompt so the model can use it
    var captionHint = '';
    if (result.caption) {
      captionHint = '\n\nThe user sent this caption with the photo: "' + result.caption + '". Use this as additional context when analyzing the image, but base your classification on what you SEE in the image.';
    }

    const triagePrompt = 'Analyze this image carefully. Respond with EXACTLY one of these formats, checking in this ORDER:\n\n1. FIRST check: Is there a Nutrition Facts panel/label ANYWHERE in the image? If YES:\n   LABEL: {product name visible on package}\n\n2. SECOND check: Is there a barcode/UPC visible? If YES:\n   BARCODE: {number}\n\n3. THIRD check: Is this food, a meal, a drink, a snack, or anything edible? If YES:\n   FOOD: {estimated quantity with unit} of {food name}. Examples: "FOOD: 2 pieces of grilled chicken breast with 1 cup of rice" or "FOOD: 3 scrambled eggs with 2 slices of toast". Be specific about portions and quantities you can see.\n\n4. If none of the above:\n   OTHER: {brief description}' + captionHint + '\n\nIMPORTANT: If you can see ANY nutrition facts panel, ingredients list, or nutritional information table, ALWAYS respond with LABEL even if other food is also visible. Packaged food with a label = LABEL, not FOOD.\nNo other text.';

    result.visionTriage = await callClaudeVision(triagePrompt, result.photoBuffer, 'image/jpeg', 200, 'food-pipeline-triage');
    console.log('[Pipeline/Intake] Vision triage: "' + result.visionTriage + '"');

    // Parse the triage result into category + data
    if (result.visionTriage.startsWith('BARCODE:')) {
      result.visionCategory = 'BARCODE';
      result.barcodeNumber = result.visionTriage.replace('BARCODE:', '').trim();
    } else if (result.visionTriage.startsWith('LABEL:')) {
      result.visionCategory = 'LABEL';
      var labelProductName = result.visionTriage.replace('LABEL:', '').trim();

      // Determine serving multiplier from caption
      var servingNote = '';
      if (result.caption) {
        var halfMatch = result.caption.match(/half/i);
        var qtyMatch = result.caption.match(/(\d+\.?\d*)/);
        if (halfMatch && !qtyMatch) {
          servingNote = " The user said: '" + result.caption + "'. Multiply the per-serving values by 0.5.";
        } else if (qtyMatch) {
          servingNote = " The user said: '" + result.caption + "'. Multiply the per-serving values by " + qtyMatch[1] + ".";
        } else if (halfMatch) {
          servingNote = " The user said: '" + result.caption + "'. Multiply the per-serving values by 0.5.";
        } else {
          servingNote = " The user said: '" + result.caption + "'. Use this to determine the quantity consumed.";
        }
      }

      var labelReadPrompt = 'Read the Nutrition Facts label in this image carefully.' + servingNote + ' Extract the EXACT numbers from the label. If no serving quantity was specified by the user, assume 1 serving. Respond in EXACTLY this format: CAL:XXX PROTEIN:XXXg CARBS:XXXg FAT:XXXg - Product name. Example: CAL:280 PROTEIN:20g CARBS:35g FAT:8g - Mission Carb Balance Tortillas';

      try {
        var labelResult = await callClaudeVision(labelReadPrompt, result.photoBuffer, 'image/jpeg', 200, 'food-pipeline-label');
        console.log('[Pipeline/Intake] Vision label read: ' + labelResult);
        var labelMatch = labelResult.match(/CAL:\s*([\d.]+)\s*PROTEIN:\s*([\d.]+)g?\s*(?:CARBS:\s*([\d.]+)g?\s*)?(?:FAT:\s*([\d.]+)g?\s*)?-\s*(.+)/i);
        if (labelMatch) {
          result.labelNumbers = {
            cal: Math.round(parseFloat(labelMatch[1])),
            protein: Math.round(parseFloat(labelMatch[2])),
            carbs: labelMatch[3] ? Math.round(parseFloat(labelMatch[3])) : 0,
            fat: labelMatch[4] ? Math.round(parseFloat(labelMatch[4])) : 0,
            name: labelMatch[5].trim(),
          };
        }
      } catch (labelErr) {
        console.error('[Pipeline/Intake] Label read failed:', labelErr.message);
      }
    } else if (result.visionTriage.startsWith('FOOD:')) {
      result.visionCategory = 'FOOD';
      result.foodDescription = result.visionTriage.replace('FOOD:', '').trim();
    } else if (result.visionTriage.startsWith('OTHER:')) {
      result.visionCategory = 'OTHER';
      result.otherDescription = result.visionTriage.replace('OTHER:', '').trim();
    } else {
      // Unexpected format — treat as OTHER
      result.visionCategory = 'OTHER';
      result.otherDescription = result.visionTriage;
    }
  } catch (err) {
    console.error('[Pipeline/Intake] Vision triage failed:', err.message);
    result.error = 'vision_failed';
  }

  return result;
}

// ============================================================
// STAGE 2: ORCHESTRATOR — Merge vision + caption, decide strategy
// Caption enhances vision, never replaces it.
// ============================================================
async function stageOrchestrator(intake) {
  const plan = {
    strategy: null,
    items: [],
    multiplier: 1,
    prioritySource: null,
    error: null,
  };

  // LABEL path — we already have numbers from intake
  if (intake.labelNumbers) {
    plan.strategy = 'label';
    plan.prioritySource = 'nutrition_label';
    plan.items = [{
      food: intake.labelNumbers.name,
      quantity: 1,
      unit: 'servings',
      raw_description: intake.labelNumbers.name,
    }];
    return plan;
  }

  // BARCODE path
  if (intake.barcodeNumber) {
    plan.strategy = 'barcode';
    plan.prioritySource = 'barcode_database';
    plan.items = [{ food: 'barcode_' + intake.barcodeNumber, quantity: 1, unit: 'servings', raw_description: intake.barcodeNumber }];
    return plan;
  }

  // FOOD path — vision saw food. Merge caption as supplementary context.
  // Also handles OTHER when caption provides food context.
  var foodInput = null;
  var isVisionFood = intake.visionCategory === 'FOOD' && intake.foodDescription;
  var isOtherWithCaption = intake.visionCategory === 'OTHER' && intake.caption;
  var isCaptionFallback = !intake.foodDescription && intake.caption && isCaptionSelfSufficient(intake.caption);

  if (isVisionFood) {
    // Vision identified food — merge with caption
    plan.strategy = 'vision_estimate';
    if (intake.caption) {
      // Caption supplements vision: "I ate one of these" + vision sees "2 donuts" = caption helps interpret
      foodInput = 'Photo shows: ' + intake.foodDescription + '\nUser caption: "' + intake.caption + '"';
      plan.prioritySource = 'vision_plus_caption';
    } else {
      foodInput = intake.foodDescription;
      plan.prioritySource = 'vision_estimate';
    }
  } else if (isOtherWithCaption) {
    // Vision said OTHER but user sent a caption — the caption might explain what we're looking at
    // e.g., photo of a receipt + "I ate 2 eggs and toast" or photo of a container + "protein shake"
    plan.strategy = 'caption_with_photo';
    foodInput = 'User caption: "' + intake.caption + '"';
    if (intake.otherDescription) {
      foodInput += '\nPhoto context: ' + intake.otherDescription;
    }
    plan.prioritySource = 'user_caption';
    console.log('[Pipeline/Orchestrator] OTHER + caption — using caption as primary, photo as context');
  } else if (isCaptionFallback) {
    // Vision returned OTHER with no caption, but somehow caption IS present and self-sufficient
    // (this handles edge cases where visionCategory didn't match above conditions)
    plan.strategy = 'nlp';
    foodInput = intake.caption;
    plan.prioritySource = 'user_caption';
    console.log('[Pipeline/Orchestrator] Falling back to caption-only (vision: ' + (intake.visionCategory || 'failed') + ')');
  } else if (intake.visionCategory === 'OTHER') {
    // OTHER with no useful caption — not food
    plan.error = 'not_food';
    return plan;
  } else if (!intake.foodDescription && !intake.caption) {
    // Vision didn't find food and there's no caption
    plan.error = 'not_food';
    return plan;
  }

  if (!foodInput) {
    plan.error = 'not_food';
    return plan;
  }

  // Extract structured items using Haiku
  var captionPriority = intake.caption
    ? '\nIMPORTANT: The user provided a caption: "' + intake.caption + '". For QUANTITY, the user\'s caption takes priority over the vision estimate. If the caption specifies a quantity (e.g. "1 serving", "half a bag", "2 pieces"), use that quantity. For FOOD IDENTITY, use vision when the caption is vague (e.g. "one of these", "this") — the photo shows what "these" or "this" refers to.'
    : '';

  var extractPrompt = 'Extract food items from this description of a food photo. Return ONLY a JSON array of objects.\nEach object: {"food": "food name", "quantity": number, "unit": "g|oz|cups|pieces|servings", "raw_description": "what was described"}' + captionPriority + '\n\nRules:\n- "2 pieces of grilled chicken breast" = {"food": "chicken breast", "quantity": 2, "unit": "pieces"}\n- "1 cup of rice" = {"food": "rice", "quantity": 1, "unit": "cups"}\n- "3 scrambled eggs with 2 slices of toast" = two items\n- Keep food names simple and searchable (e.g. "chicken breast" not "grilled boneless skinless chicken")\n- For branded items, use the generic food name\n- Return ONLY the JSON array, nothing else.';

  try {
    var raw = await callHaiku(extractPrompt, foodInput, 400, 'food-pipeline-extract');
    var cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
    var items;
    try {
      items = JSON.parse(cleaned);
    } catch (parseErr) {
      var arrayMatch = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
      if (arrayMatch) {
        items = JSON.parse(arrayMatch[0]);
      } else {
        throw new Error('No JSON array found in: ' + cleaned.substring(0, 100));
      }
    }

    if (Array.isArray(items) && items.length > 0) {
      if (items.length > MAX_ITEMS) {
        plan.items = items.slice(0, MAX_ITEMS);
        plan.error = 'truncated_' + items.length;
        console.log('[Pipeline/Orchestrator] Truncated from ' + items.length + ' to ' + MAX_ITEMS + ' items');
      } else {
        plan.items = items;
      }
      console.log('[Pipeline/Orchestrator] Extracted ' + plan.items.length + ' items from strategy=' + plan.strategy);
    } else {
      plan.error = 'haiku_no_items';
    }
  } catch (err) {
    console.error('[Pipeline/Orchestrator] Haiku extraction failed:', err.message);
    plan.error = 'haiku_failed';
  }

  // Detect multiplier from caption
  if (intake.caption) {
    var servMatch = intake.caption.match(/(\d+\.?\d*)\s*serving/i);
    var halfMatch2 = intake.caption.match(/\bhalf\b/i);
    if (servMatch) plan.multiplier = parseFloat(servMatch[1]);
    else if (halfMatch2) plan.multiplier = 0.5;
  }

  return plan;
}

// ============================================================
// STAGE 3: DETERMINISTIC — Pure lookup + math
// ============================================================
async function stageDeterministic(intake, plan) {
  const result = {
    items: [],
    totalCal: 0,
    totalProtein: 0,
    totalCarbs: 0,
    totalFat: 0,
    notFoundItems: [],
    error: null,
  };

  // LABEL — numbers come straight from intake
  if (plan.strategy === 'label') {
    var ln = intake.labelNumbers;
    result.items = [{
      name: ln.name,
      cal: ln.cal,
      prot: ln.protein,
      carbs: ln.carbs,
      fat: ln.fat,
    }];
    result.totalCal = ln.cal;
    result.totalProtein = ln.protein;
    result.totalCarbs = ln.carbs;
    result.totalFat = ln.fat;
    return result;
  }

  // BARCODE — lookup in databases
  if (plan.strategy === 'barcode') {
    var barcode = intake.barcodeNumber;
    var product = await lookupBarcode(barcode);

    if (!product) {
      console.log('[Pipeline/Deterministic] OpenFoodFacts miss for ' + barcode + ', trying UPC Item DB...');
      product = await lookupBarcodeUPC(barcode);
      if (product) console.log('[Pipeline/Deterministic] UPC Item DB hit: ' + product.name);
    }

    if (product && product.calories > 0) {
      result.barcodeProduct = product;
      result.items = [{
        name: (product.name + ' ' + (product.brand || '')).trim(),
        cal: Math.round(product.calories),
        prot: Math.round(product.protein),
        carbs: Math.round(product.carbs),
        fat: Math.round(product.fat),
        servingSize: product.serving_size,
      }];
      result.totalCal = Math.round(product.calories);
      result.totalProtein = Math.round(product.protein);
      result.totalCarbs = Math.round(product.carbs);
      result.totalFat = Math.round(product.fat);
      return result;
    }

    if (product && product.calories === 0) {
      result.barcodeProductName = product.name;
    }

    // Try vision label read as fallback for barcode
    if (intake.photoBuffer) {
      try {
        var labelPrompt = "I couldn't find this barcode in my database. Look at this product photo \u2014 can you see a nutrition facts label or any nutritional information? If yes, respond with: CAL:XXX PROTEIN:XXXg - Product name. If no nutrition info is visible, respond with: NO_LABEL";
        var labelResult = await callClaudeVision(labelPrompt, intake.photoBuffer, 'image/jpeg', 150, 'food-pipeline-label-fallback');
        console.log('[Pipeline/Deterministic] Vision label fallback: ' + labelResult);
        var labelMatch = labelResult.match(/CAL:\s*([\d.]+)\s*PROTEIN:\s*([\d.]+)g?\s*-\s*(.+)/i);
        if (labelMatch) {
          var lCal = Math.round(parseFloat(labelMatch[1]));
          var lProt = Math.round(parseFloat(labelMatch[2]));
          var lDesc = labelMatch[3].trim();
          result.items = [{ name: lDesc, cal: lCal, prot: lProt, carbs: 0, fat: 0 }];
          result.totalCal = lCal;
          result.totalProtein = lProt;
          result.labelFallback = true;
          return result;
        }
      } catch (labelErr) {
        console.error('[Pipeline/Deterministic] Vision label fallback failed:', labelErr.message);
      }
    }

    result.error = 'barcode_not_found';
    return result;
  }

  // FOOD / NLP / CAPTION — lookup each item via nutrition APIs
  if (plan.items.length === 0) {
    // No items extracted — try direct vision estimation as last resort
    if (intake.photoBuffer) {
      try {
        var estimatePrompt = "Look at this food photo carefully." + (intake.caption ? ' The user said: "' + intake.caption + '". Use this to determine the quantity and what the food is.' : '') + " If you can see a NUTRITION FACTS LABEL, read the EXACT numbers from the label and multiply by the number of servings indicated. If no label is visible, estimate calories and protein from what you see. Respond in EXACTLY this format: CAL:XXX PROTEIN:XXXg - Brief description. Be precise. Read labels when visible.";
        var estResult = await callClaudeVision(estimatePrompt, intake.photoBuffer, 'image/jpeg', 150, 'food-pipeline-estimate');
        console.log('[Pipeline/Deterministic] Vision estimate fallback: ' + estResult);
        var estMatch = estResult.match(/CAL:\s*(\d+)\s*PROTEIN:\s*(\d+)g?\s*-\s*(.+)/i);
        if (estMatch) {
          var eCal = parseInt(estMatch[1], 10);
          var eProt = parseInt(estMatch[2], 10);
          var eDesc = estMatch[3].trim();
          result.items = [{ name: eDesc, cal: eCal, prot: eProt, carbs: 0, fat: 0 }];
          result.totalCal = eCal;
          result.totalProtein = eProt;
          result.visionFallback = true;
          return result;
        }
      } catch (estErr) {
        console.error('[Pipeline/Deterministic] Vision estimate failed:', estErr.message);
      }
    }
    result.error = 'no_items';
    return result;
  }

  // Build batch ingredients for Edamam
  var batchIngredients = plan.items.map(function(item) {
    var qty = item.quantity || 1;
    var unit = item.unit || 'pieces';
    if (unit === 'g') return qty + 'g ' + item.food;
    if (unit === 'oz') return qty + 'oz ' + item.food;
    if (unit === 'cups') return qty + ' cups ' + item.food;
    if (qty > 1) return qty + ' ' + item.food;
    return item.raw_description || item.food;
  });

  // Try batch lookup first
  var batchResults = null;
  try {
    batchResults = await lookupNutritionBatch(batchIngredients);
    console.log('[Pipeline/Deterministic] Batch API succeeded for ' + batchIngredients.length + ' items');
  } catch (batchErr) {
    console.warn('[Pipeline/Deterministic] Batch API failed:', batchErr.message);
  }

  for (var i = 0; i < plan.items.length; i++) {
    var item = plan.items[i];
    var itemResult = null;

    // Try batch result first
    if (batchResults && batchResults[i] && batchResults[i].parsed) {
      var br = batchResults[i];
      itemResult = {
        name: item.raw_description || item.food,
        cal: br.calories,
        prot: Math.round(br.protein),
        carbs: Math.round(br.carbs),
        fat: Math.round(br.fat),
      };
    }

    // Fallback to per-item lookup
    if (!itemResult) {
      if (batchResults) {
        console.warn('[Pipeline/Deterministic] Batch missed "' + batchIngredients[i] + '", trying per-item fallback');
      }
      itemResult = await lookupSingleItem(item);
    }

    if (itemResult.notFound) {
      result.notFoundItems.push(itemResult.name);
    }

    result.items.push(itemResult);
    result.totalCal += itemResult.cal;
    result.totalProtein += itemResult.prot;
    result.totalCarbs += (itemResult.carbs || 0);
    result.totalFat += (itemResult.fat || 0);
  }

  // Apply multiplier
  if (plan.multiplier !== 1) {
    result.totalCal = Math.round(result.totalCal * plan.multiplier);
    result.totalProtein = Math.round(result.totalProtein * plan.multiplier);
    result.totalCarbs = Math.round(result.totalCarbs * plan.multiplier);
    result.totalFat = Math.round(result.totalFat * plan.multiplier);
    for (var j = 0; j < result.items.length; j++) {
      result.items[j].cal = Math.round(result.items[j].cal * plan.multiplier);
      result.items[j].prot = Math.round(result.items[j].prot * plan.multiplier);
      result.items[j].carbs = Math.round((result.items[j].carbs || 0) * plan.multiplier);
      result.items[j].fat = Math.round((result.items[j].fat || 0) * plan.multiplier);
    }
  }

  result.totalCal = Math.round(result.totalCal);
  result.totalProtein = Math.round(result.totalProtein);
  result.totalCarbs = Math.round(result.totalCarbs);
  result.totalFat = Math.round(result.totalFat);

  // If ALL items not found, try vision fallback
  if (result.notFoundItems.length === result.items.length && result.items.length > 0) {
    if (intake.photoBuffer) {
      try {
        var fbPrompt = "Look at this food photo carefully." + (intake.caption ? ' The user said: "' + intake.caption + '".' : '') + " Estimate calories and protein from what you see. Respond in EXACTLY this format: CAL:XXX PROTEIN:XXXg - Brief description.";
        var fbResult = await callClaudeVision(fbPrompt, intake.photoBuffer, 'image/jpeg', 150, 'food-pipeline-fallback');
        var fbMatch = fbResult.match(/CAL:\s*(\d+)\s*PROTEIN:\s*(\d+)g?\s*-\s*(.+)/i);
        if (fbMatch) {
          result.items = [{ name: fbMatch[3].trim(), cal: parseInt(fbMatch[1], 10), prot: parseInt(fbMatch[2], 10), carbs: 0, fat: 0 }];
          result.totalCal = parseInt(fbMatch[1], 10);
          result.totalProtein = parseInt(fbMatch[2], 10);
          result.totalCarbs = 0;
          result.totalFat = 0;
          result.notFoundItems = [];
          result.visionFallback = true;
        }
      } catch (fbErr) {
        console.error('[Pipeline/Deterministic] All-miss vision fallback failed:', fbErr.message);
      }
    }
    if (!result.visionFallback) {
      result.error = 'all_lookup_failed';
    }
  }

  return result;
}

// Single-item nutrition lookup helper
async function lookupSingleItem(item) {
  var searchQuery = item.food;
  if (item.quantity && item.unit === 'g') {
    searchQuery = item.food + ' ' + item.quantity + 'g';
  } else if (item.quantity && item.unit === 'oz') {
    searchQuery = item.food + ' ' + item.quantity + 'oz';
  }

  var results;
  try {
    results = await lookupNutrition(searchQuery);
  } catch (err) {
    console.error('[Pipeline/Deterministic] Nutrition lookup error:', err.message);
    return { name: item.raw_description || item.food, cal: 0, prot: 0, carbs: 0, fat: 0, qtyLabel: '?', notFound: true };
  }

  if (results && results.length > 0) {
    var r = results[0];
    var cal = r.calories;
    var prot = r.protein_g;
    var carbs = r.carbohydrates_total_g;
    var fat = r.fat_total_g;

    if (item.unit === 'pieces' || item.unit === 'servings') {
      var qty = item.quantity || 1;
      if (qty > 1) {
        cal = Math.round(cal * qty);
        prot = Math.round(prot * qty * 10) / 10;
        carbs = Math.round(carbs * qty * 10) / 10;
        fat = Math.round(fat * qty * 10) / 10;
      }
    }
    if (item.unit === 'cups') {
      var cupQty = item.quantity || 1;
      var cupMult = cupQty * 2.5;
      cal = Math.round(cal * cupMult);
      prot = Math.round(prot * cupMult * 10) / 10;
      carbs = Math.round(carbs * cupMult * 10) / 10;
      fat = Math.round(fat * cupMult * 10) / 10;
    }

    var qtyLabel = item.quantity ? item.quantity + (item.unit === 'g' ? 'g' : item.unit === 'oz' ? 'oz' : 'x') : '';
    return {
      name: item.raw_description || item.food,
      cal: Math.round(cal), prot: Math.round(prot), carbs: Math.round(carbs), fat: Math.round(fat),
      qtyLabel: qtyLabel,
    };
  }

  return { name: item.raw_description || item.food, cal: 0, prot: 0, carbs: 0, fat: 0, qtyLabel: '?', notFound: true };
}

// ============================================================
// STAGE 4: SANITY CHECK — Haiku reviews final numbers
// ============================================================
async function stageSanityCheck(nutritionResult) {
  var final = {
    items: nutritionResult.items.map(function(d) {
      return { name: d.name, cal: d.cal, prot: d.prot, carbs: d.carbs || 0, fat: d.fat || 0, corrected: false };
    }),
    totalCal: nutritionResult.totalCal,
    totalProtein: nutritionResult.totalProtein,
    totalCarbs: nutritionResult.totalCarbs,
    totalFat: nutritionResult.totalFat,
    corrections: [],
    error: null,
  };

  // Skip sanity check ONLY for label reads (we trust the actual label numbers)
  // Previously skipped for all single items, which let 4-cal donuts through.
  if (nutritionResult.labelSource || nutritionResult.labelFallback) {
    return final;
  }

  try {
    var sanityPrompt = 'You are a nutrition expert. Review these food items and their calorie/protein values. For each item, is the nutrition value REASONABLE? If any value is clearly wrong (e.g., 900 cal for 2 pieces of fruit, or 0 cal for a cheeseburger), provide your best estimate instead.\n\nReturn ONLY a JSON object: {"approved": true/false, "corrections": [{"index": 0, "cal": 150, "protein": 2, "carbs": 35, "fat": 1, "reason": "pineapple is ~80cal per cup, 2 pieces = 150 cal"}], "note": "optional brief note"}\n\nIf all values look reasonable, return: {"approved": true, "corrections": [], "note": ""}';

    var itemSummary = final.items.map(function(d, i) {
      return (i + 1) + '. ' + d.name + ': ' + d.cal + ' cal, ' + d.prot + 'g protein, ' + d.carbs + 'g carbs, ' + d.fat + 'g fat';
    }).join('\n');

    var sanityRaw = await callHaiku(sanityPrompt, itemSummary, 400, 'food-pipeline-sanity');
    var sanityCleaned = sanityRaw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

    var sanity = JSON.parse(sanityCleaned);
    if (!sanity.approved && sanity.corrections && sanity.corrections.length > 0) {
      console.log('[Pipeline/Sanity] Corrections:', JSON.stringify(sanity.corrections));
      for (var c = 0; c < sanity.corrections.length; c++) {
        var corr = sanity.corrections[c];
        if (corr.index >= 0 && corr.index < final.items.length) {
          var old = final.items[corr.index];
          console.log('[Pipeline/Sanity] Correcting ' + old.name + ': ' + old.cal + ' cal -> ' + corr.cal + ' cal (' + corr.reason + ')');
          final.totalCal = final.totalCal - old.cal + corr.cal;
          final.totalProtein = final.totalProtein - old.prot + (corr.protein || old.prot);
          final.totalCarbs = final.totalCarbs - old.carbs + (corr.carbs || old.carbs);
          final.totalFat = final.totalFat - old.fat + (corr.fat || old.fat);
          old.cal = corr.cal;
          old.prot = corr.protein || old.prot;
          old.carbs = corr.carbs || old.carbs;
          old.fat = corr.fat || old.fat;
          old.corrected = true;
          final.corrections.push({ name: old.name, reason: corr.reason });
        }
      }
      final.totalCal = Math.round(final.totalCal);
      final.totalProtein = Math.round(final.totalProtein);
      final.totalCarbs = Math.round(final.totalCarbs);
      final.totalFat = Math.round(final.totalFat);
    }
  } catch (sanityErr) {
    console.warn('[Pipeline/Sanity] Check failed:', sanityErr.message, '— using original values');
  }

  return final;
}

// ============================================================
// Build confirmation message with edit buttons
// ============================================================
function buildConfirmation(finalResult, options) {
  var itemDetails = finalResult.items;
  var itemLines = '';
  for (var i = 0; i < itemDetails.length; i++) {
    var d = itemDetails[i];
    if (d.notFound) {
      itemLines += '\u26A0\uFE0F ' + d.name + ' (not found in database)\n';
    } else {
      itemLines += '\uD83C\uDF7D\uFE0F ' + d.name + '\n';
      itemLines += '   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + (d.carbs || 0) + 'g carbs | ' + (d.fat || 0) + 'g fat\n';
    }
  }

  var confirmMsg = '';
  if (itemDetails.length > 1) {
    confirmMsg = itemLines + '\n\uD83D\uDCCA Total: ' + finalResult.totalCal + ' cal | ' + finalResult.totalProtein + 'g protein | ' + finalResult.totalCarbs + 'g carbs | ' + finalResult.totalFat + 'g fat';
  } else {
    confirmMsg = itemLines;
  }

  if (options.caption) {
    confirmMsg += '\n\uD83D\uDCDD Based on: "' + options.caption + '"';
  }
  if (options.visionFallback) {
    confirmMsg += '\n\u26A0\uFE0F Visual estimate (no database match)';
  }
  if (options.labelFallback) {
    confirmMsg += '\n\uD83D\uDCCB Read from product label';
  }
  if (options.truncated) {
    confirmMsg += "\n\n\u26A0\uFE0F That's a lot of food! Billy can handle up to 10 items at once. I got the first 10 \u2014 log the rest in a second message. \uD83D\uDC10";
  }
  if (options.source === 'photo_label') {
    confirmMsg += '\n\nRead from label. Is this right?';
  } else {
    confirmMsg += '\n\nIs this right?';
  }

  // Build keyboard with edit buttons
  var ts = Date.now();
  var keyboard = [];

  var editRow = [];
  for (var e = 0; e < Math.min(itemDetails.length, MAX_ITEMS); e++) {
    editRow.push({ text: '\u270F\uFE0F #' + (e + 1), callback_data: 'food_edit_' + e + '_' + ts });
    if (editRow.length === 4) {
      keyboard.push(editRow.slice());
      editRow = [];
    }
  }
  if (editRow.length > 0) keyboard.push(editRow);

  keyboard.push([
    { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
    { text: "\u26A0\uFE0F Doesn't look right", callback_data: 'food_no_' + ts },
  ]);

  return { message: confirmMsg, keyboard: keyboard };
}


// ============================================================
// MAIN ENTRY POINT — handlePhotoFood
// Architecture: ALWAYS run vision first. Caption supplements, never replaces.
// No caption-priority bypass. Vision is the source of truth for photos.
// ============================================================
async function handlePhotoFood(incoming, userId, user, channel, replyTo, _db) {
  try {
    await channel.sendMessage(replyTo, '\uD83D\uDCF8 Processing your photo...');

    // === STAGE 1: INTAKE — always runs vision ===
    var intake = await stageIntake(incoming);

    if (intake.error === 'no_photo' || intake.error === 'photo_download_failed') {
      await channel.sendMessage(replyTo, "Couldn't analyze that photo. Try typing what you ate instead: 500 cal 30g protein \uD83D\uDC10");
      return;
    }

    // If vision failed entirely, try caption-only as last resort
    if (intake.error === 'vision_failed') {
      var caption = incoming.body || '';
      if (caption && isCaptionSelfSufficient(caption)) {
        console.log('[Pipeline] Vision failed but caption is self-sufficient, routing to NLP');
        var foodHandler = require('./food');
        var captionUser = await db.getUser(userId);
        try {
          var captionResult = await foodHandler.handle({ message: caption, extracted: caption }, captionUser, db);
          if (captionResult.keyboard) {
            await channel.sendMessageWithKeyboard(replyTo, captionResult.response, captionResult.keyboard);
          } else {
            await channel.sendMessage(replyTo, captionResult.response);
          }
          return;
        } catch (captionErr) {
          console.error('[Pipeline] Caption fallback also failed:', captionErr.message);
        }
      }
      await channel.sendMessage(replyTo, "Couldn't analyze that photo. Try typing what you ate instead: 500 cal 30g protein \uD83D\uDC10");
      return;
    }

    // === STAGE 2: ORCHESTRATOR ===
    var plan = await stageOrchestrator(intake);

    if (plan.error === 'not_food') {
      await channel.sendMessage(replyTo, "That doesn't look like food or a barcode. Send me a pic of your meal or a barcode to log nutrition! \uD83D\uDC10");
      return;
    }
    if (plan.error === 'haiku_failed') {
      await channel.sendMessage(replyTo, "Couldn't parse those food items. Try a simpler description or just type: 500 cal 30g protein \uD83D\uDC10");
      return;
    }
    if (plan.error === 'haiku_no_items' && !intake.photoBuffer) {
      await channel.sendMessage(replyTo, "Couldn't parse those food items. Try a simpler description or just type: 500 cal 30g protein \uD83D\uDC10");
      return;
    }

    // === STAGE 3: DETERMINISTIC ===
    var nutrition = await stageDeterministic(intake, plan);

    if (nutrition.error === 'barcode_not_found') {
      await channel.sendMessage(replyTo, "Barcode not in my database and I can't read a label. Type the numbers: 500 cal 30g protein \uD83D\uDC10");
      return;
    }
    if (nutrition.error === 'all_lookup_failed') {
      await channel.sendMessage(replyTo, "Couldn't find nutrition data for those foods. Type the numbers directly: 500 cal 30g protein \uD83D\uDC10");
      return;
    }
    if (nutrition.error === 'no_items') {
      await channel.sendMessage(replyTo, "Couldn't parse those food items. Try a simpler description or just type: 500 cal 30g protein \uD83D\uDC10");
      return;
    }

    // BARCODE with per-serving data — ask for quantity
    if (plan.strategy === 'barcode' && nutrition.barcodeProduct) {
      var product = nutrition.barcodeProduct;
      var perServing = {
        mealName: nutrition.items[0].name,
        itemNames: [nutrition.items[0].name],
        perCal: nutrition.items[0].cal,
        perProtein: nutrition.items[0].prot,
        perCarbs: nutrition.items[0].carbs,
        perFat: nutrition.items[0].fat,
        servingSize: product.serving_size,
      };
      await db.setPendingHandler(userId, 'barcode_qty', JSON.stringify(perServing));
      var qtyMsg = 'Scanned! ' + perServing.mealName + '\n\n\uD83D\uDCCF Per serving (' + (product.serving_size || '1 serving') + '):\n\uD83D\uDD25 ' + perServing.perCal + ' cal | ' + perServing.perProtein + 'g protein | ' + perServing.perCarbs + 'g carbs | ' + perServing.perFat + 'g fat\n\nHow many servings?';
      var qtyKeyboard = [
        [
          { text: 'Just 1', callback_data: 'barcode_qty_1' },
          { text: '2 servings', callback_data: 'barcode_qty_2' },
        ],
        [
          { text: '3 servings', callback_data: 'barcode_qty_3' },
          { text: 'Other amount', callback_data: 'barcode_qty_other' },
        ]
      ];
      await channel.sendMessageWithKeyboard(replyTo, qtyMsg, qtyKeyboard);
      return;
    }

    // === STAGE 4: SANITY CHECK ===
    var final = await stageSanityCheck(nutrition);

    // Determine source tag
    var source = 'photo_lookup';
    if (plan.strategy === 'label') source = 'photo_label';
    else if (plan.strategy === 'barcode') source = 'photo_barcode';
    else if (nutrition.visionFallback) source = 'photo_vision_fallback';
    else if (nutrition.labelFallback) source = 'photo_label_fallback';
    else if (plan.strategy === 'caption_with_photo') source = 'photo_caption';

    // Save to pending
    var mealName = final.items.map(function(d) { return d.name; }).join(' + ');
    var pendingData = {
      mealName: mealName.substring(0, 100),
      itemNames: final.items.map(function(d) { return d.name; }),
      itemDetails: final.items.map(function(d) { return { name: d.name, cal: d.cal, prot: d.prot, carbs: d.carbs || 0, fat: d.fat || 0 }; }),
      totalCal: final.totalCal,
      totalProtein: final.totalProtein,
      totalCarbs: final.totalCarbs,
      totalFat: final.totalFat,
      source: source,
    };
    await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));

    // Build and send confirmation
    var truncated = plan.error && plan.error.startsWith('truncated_');
    var confirmCaption = incoming.body || null;
    var confirm = buildConfirmation(final, {
      caption: confirmCaption,
      visionFallback: nutrition.visionFallback || false,
      labelFallback: nutrition.labelFallback || false,
      source: source,
      truncated: truncated,
    });

    await channel.sendMessageWithKeyboard(replyTo, confirm.message, confirm.keyboard);

  } catch (err) {
    console.error('[Pipeline] Unexpected error:', err.message, err.stack);
    await channel.sendMessage(replyTo, "Something went wrong processing that. Try again or type it as: 500 cal 30g protein \uD83D\uDC10");
  }
}

module.exports = { handlePhotoFood };
