export interface EngineItem {
  id: string; // Product or variant ID
  quantity: number;
  unitPrice: number;
  manualDiscountPercentage: number; // The manual discount per line item (0-100)
  categoryIds?: string[]; // IDs of categories this product belongs to
}

export interface EngineDiscount {
  id: string;
  method: "code" | "automatic";
  code?: string | null;
  title?: string | null;
  type: "percentage" | "fixed_amount";
  value: number;
  targetType: "order" | "specific_categories";
  targetIds?: string[];
  minRequirement?: {
    type: "none" | "min_amount";
    value: number | null;
  };
}

export interface DiscountEngineResult {
  subtotal: number; // Sum of price * quantity
  itemDiscountsTotal: number; // Sum of manual line item discounts
  subtotalAfterItemDiscounts: number; // subtotal - itemDiscountsTotal
  globalDiscountTotal: number; // Manual global discount amount
  promoDiscountTotal: number; // Discount from the promo codes/automatic rules
  totalDiscount: number; // itemDiscountsTotal + globalDiscountTotal + promoDiscountTotal
  taxableSubtotal: number; // subtotal - totalDiscount
  tax: number; // 16% of taxableSubtotal
  total: number; // taxableSubtotal + tax
  appliedPromo?: EngineDiscount | null; // The promo that was effectively applied
  error?: string; // If a code was provided but invalid
  processedItems?: (EngineItem & { finalDiscountAmt: number; finalSubtotal: number; tax: number; total: number })[];
}

/**
 * Core function to calculate totals and apply discounts.
 * 
 * Rules:
 * 1. Manual line item discounts are applied FIRST.
 * 2. Then, the manual global discount is applied.
 * 3. Then, the engine looks at all automatic discounts + the optional entered promo code.
 * 4. It finds the *best* applicable discount (the one that gives the most savings) and applies ONLY that one. 
 *    (Cascading the global promo over the already manual-discounted subtotal).
 * 5. Calculates IVA (16%) on the final taxable subtotal.
 */
export function calculateOrderTotals(
  items: EngineItem[],
  availableDiscounts: EngineDiscount[],
  enteredPromoCode?: string | null,
  globalDiscountType: "percentage" | "fixed_amount" | "none" = "none",
  globalDiscountValue: number = 0
): DiscountEngineResult {
  const round2 = (val: number) => Math.round((val + Number.EPSILON) * 100) / 100;

  // Keep original items (since input unitPrice is already ex-VAT)
  const itemsExVAT = items;

  // Keep original global discount value (ex-VAT)
  const globalDiscountValueExVAT = globalDiscountValue;

  // Keep original promo discounts and requirements (ex-VAT)
  const availableDiscountsExVAT = availableDiscounts;

  // 1. Calculate Base Subtotals & Manual Discounts
  let subtotal = 0;
  let itemDiscountsTotal = 0;

  itemsExVAT.forEach(item => {
    const itemGross = item.unitPrice * item.quantity;
    const itemDiscount = itemGross * ((item.manualDiscountPercentage || 0) / 100);
    subtotal += itemGross;
    itemDiscountsTotal += itemDiscount;
  });

  subtotal = round2(subtotal);
  itemDiscountsTotal = round2(itemDiscountsTotal);
  const subtotalAfterItemDiscounts = round2(subtotal - itemDiscountsTotal);

  // Apply Manual Global Discount
  let globalDiscountTotal = 0;
  if (globalDiscountType === "percentage") {
    globalDiscountTotal = subtotalAfterItemDiscounts * (globalDiscountValueExVAT / 100);
  } else if (globalDiscountType === "fixed_amount") {
    globalDiscountTotal = Math.min(globalDiscountValueExVAT, subtotalAfterItemDiscounts);
  }
  globalDiscountTotal = round2(globalDiscountTotal);

  const subtotalAfterGlobal = round2(subtotalAfterItemDiscounts - globalDiscountTotal);

  // 2. Filter Candidate Promos (Automatics + Valid Code)
  let candidatePromos: EngineDiscount[] = availableDiscountsExVAT.filter(d => d.method === "automatic");
  
  let codeError: string | undefined;
  
  if (enteredPromoCode) {
    const codePromo = availableDiscountsExVAT.find(
      d => d.method === "code" && d.code?.toUpperCase() === enteredPromoCode.toUpperCase()
    );
    if (codePromo) {
      candidatePromos.push(codePromo);
    } else {
      codeError = "El código ingresado no existe o no está vigente.";
    }
  }

  // 3. Evaluate Promos and Find Best
  let bestPromo: EngineDiscount | null = null;
  let maxPromoSavings = 0;

  for (const promo of candidatePromos) {
    // Check minimum requirements (evaluated against subtotalAfterGlobal)
    if (promo.minRequirement?.type === "min_amount" && promo.minRequirement.value) {
      if (subtotalAfterGlobal < promo.minRequirement.value) {
        if (promo.code?.toUpperCase() === enteredPromoCode?.toUpperCase()) {
          const originalPromo = availableDiscounts.find(d => d.id === promo.id);
          const reqValue = originalPromo?.minRequirement?.value || promo.minRequirement.value;
          codeError = `El código requiere una compra mínima de $${round2(reqValue)}.`;
        }
        continue;
      }
    }

    let currentSavings = 0;

    if (promo.targetType === "order") {
      if (promo.type === "percentage") {
        currentSavings = subtotalAfterGlobal * (promo.value / 100);
      } else if (promo.type === "fixed_amount") {
        currentSavings = Math.min(promo.value, subtotalAfterGlobal); // Cant discount more than we have
      }
    } else if (promo.targetType === "specific_categories" && promo.targetIds && promo.targetIds.length > 0) {
      // Calculate eligible subtotal
      let eligibleSubtotal = 0;
      itemsExVAT.forEach(item => {
        // If the item belongs to any of the target categories (case insensitive)
        const isEligible = item.categoryIds?.some(id => 
          promo.targetIds!.some(tId => tId.trim().toLowerCase() === id.trim().toLowerCase())
        );
        if (isEligible) {
          const itemNetBeforeGlobal = (item.unitPrice * item.quantity) * (1 - (item.manualDiscountPercentage || 0) / 100);
          const itemGlobal = subtotalAfterItemDiscounts > 0 ? globalDiscountTotal * (itemNetBeforeGlobal / subtotalAfterItemDiscounts) : 0;
          eligibleSubtotal += (itemNetBeforeGlobal - itemGlobal);
        }
      });

      if (eligibleSubtotal > 0) {
        if (promo.type === "percentage") {
          currentSavings = eligibleSubtotal * (promo.value / 100);
        } else if (promo.type === "fixed_amount") {
          currentSavings = Math.min(promo.value, eligibleSubtotal);
        }
      } else {
         if (promo.code?.toUpperCase() === enteredPromoCode?.toUpperCase()) {
          codeError = `El código no aplica a los productos seleccionados.`;
        }
      }
    }

    if (currentSavings > maxPromoSavings) {
      maxPromoSavings = currentSavings;
      bestPromo = promo;
      // Clear error if the code was actually the best promo and applied successfully
      if (promo.code?.toUpperCase() === enteredPromoCode?.toUpperCase()) {
         codeError = undefined;
      }
    }
  }

  const promoDiscountTotal = round2(maxPromoSavings);
  const totalDiscount = round2(itemDiscountsTotal + globalDiscountTotal + promoDiscountTotal);
  const taxableSubtotal = round2(Math.max(0, subtotal - totalDiscount));
  const tax = round2(taxableSubtotal * 0.16); // 16% IVA
  const total = round2(taxableSubtotal + tax);

  // 4. Distribute discounts and taxes to items for CFDI/Invoice generation with cent-by-cent adjustments
  const rawItems = itemsExVAT.map(item => {
    const itemGross = item.unitPrice * item.quantity;
    const itemManualDiscount = itemGross * ((item.manualDiscountPercentage || 0) / 100);
    const itemNetBeforeGlobal = itemGross - itemManualDiscount;
    const itemGlobalDiscount = subtotalAfterItemDiscounts > 0 ? globalDiscountTotal * (itemNetBeforeGlobal / subtotalAfterItemDiscounts) : 0;
    const itemNetAfterGlobal = itemNetBeforeGlobal - itemGlobalDiscount;
    
    let itemPromoDiscount = 0;
    
    if (bestPromo && promoDiscountTotal > 0) {
      if (bestPromo.targetType === "order") {
        // Distribute proportionally based on itemNetAfterGlobal / subtotalAfterGlobal
        const ratio = subtotalAfterGlobal > 0 ? (itemNetAfterGlobal / subtotalAfterGlobal) : 0;
        itemPromoDiscount = promoDiscountTotal * ratio;
      } else if (bestPromo.targetType === "specific_categories" && bestPromo.targetIds) {
        const isEligible = item.categoryIds?.some(id => 
          bestPromo?.targetIds!.some(tId => tId.trim().toLowerCase() === id.trim().toLowerCase())
        );
        if (isEligible) {
          // Calculate eligible subtotal to find ratio
          let eligibleSubtotal = 0;
          itemsExVAT.forEach(i => {
            if (i.categoryIds?.some(id => bestPromo?.targetIds!.some(tId => tId.trim().toLowerCase() === id.trim().toLowerCase()))) {
              const iGross = i.unitPrice * i.quantity;
              const iManual = iGross * ((i.manualDiscountPercentage || 0) / 100);
              const iNetBeforeGlobal = iGross - iManual;
              const iGlobal = subtotalAfterItemDiscounts > 0 ? globalDiscountTotal * (iNetBeforeGlobal / subtotalAfterItemDiscounts) : 0;
              eligibleSubtotal += (iNetBeforeGlobal - iGlobal);
            }
          });
          const ratio = eligibleSubtotal > 0 ? (itemNetAfterGlobal / eligibleSubtotal) : 0;
          itemPromoDiscount = promoDiscountTotal * ratio;
        }
      }
    }

    const rawDiscount = itemManualDiscount + itemGlobalDiscount + itemPromoDiscount;
    return {
      item,
      itemGross,
      rawDiscount
    };
  });

  // Step 1: Assign and adjust rounded discounts to ensure Sum(discount) === totalDiscount exactly
  let assignedDiscounts = rawItems.map(ri => round2(ri.rawDiscount));
  let sumAssignedDiscounts = assignedDiscounts.reduce((s, v) => s + v, 0);
  let discountDiff = round2(totalDiscount - sumAssignedDiscounts);

  if (discountDiff !== 0 && rawItems.length > 0) {
    const step = discountDiff > 0 ? 0.01 : -0.01;
    let iterations = Math.round(Math.abs(discountDiff) * 100);
    
    for (let i = 0; i < rawItems.length && iterations > 0; i++) {
      const idx = rawItems.length - 1 - i; // Adjust from last items
      const target = round2(assignedDiscounts[idx] + step);
      if (target >= 0 && target <= rawItems[idx].itemGross) {
        assignedDiscounts[idx] = target;
        iterations--;
      }
    }
  }

  // Step 2: Calculate item-level bases and unadjusted taxes
  const itemBases = rawItems.map((ri, idx) => round2(ri.itemGross - assignedDiscounts[idx]));
  let assignedTaxes = itemBases.map(base => round2(base * 0.16));
  let sumAssignedTaxes = assignedTaxes.reduce((s, v) => s + v, 0);
  let taxDiff = round2(tax - sumAssignedTaxes);

  // Step 3: Adjust taxes to ensure Sum(tax) === tax exactly and keep within SAT tolerance
  if (taxDiff !== 0 && rawItems.length > 0) {
    const step = taxDiff > 0 ? 0.01 : -0.01;
    let iterations = Math.round(Math.abs(taxDiff) * 100);

    for (let i = 0; i < rawItems.length && iterations > 0; i++) {
      const idx = rawItems.length - 1 - i;
      const base = itemBases[idx];
      const unadjusted = round2(base * 0.16);
      const target = round2(assignedTaxes[idx] + step);
      if (Math.abs(target - unadjusted) <= 0.015) {
        assignedTaxes[idx] = target;
        iterations--;
      }
    }
  }

  // Step 4: Map back to processedItems
  const processedItems = rawItems.map((ri, idx) => {
    const finalDiscountAmt = assignedDiscounts[idx];
    const finalSubtotal = itemBases[idx];
    const itemTax = assignedTaxes[idx];
    const itemTotal = round2(finalSubtotal + itemTax);

    return {
      ...ri.item,
      finalDiscountAmt,
      finalSubtotal,
      tax: itemTax,
      total: itemTotal
    };
  });

  const originalAppliedPromo = bestPromo
    ? availableDiscounts.find(d => d.id === bestPromo.id)
    : null;

  return {
    subtotal,
    itemDiscountsTotal,
    subtotalAfterItemDiscounts,
    globalDiscountTotal,
    promoDiscountTotal,
    totalDiscount,
    taxableSubtotal,
    tax,
    total,
    appliedPromo: originalAppliedPromo,
    error: codeError,
    processedItems
  };
}

export interface DistributeItemInput {
  quantity: number;
  unitPrice: number;
  discountPercentage?: number;
  manualDiscountPercentage?: number;
  [key: string]: any;
}

/**
 * Distributes a pre-calculated discount and tax among a set of items proportionally,
 * adjusting for rounding differences (centavo a centavo) to match target totals exactly.
 */
export function distributeDiscountAndTax<T extends DistributeItemInput>(
  items: T[],
  totalDiscount: number,
  targetTax: number,
  targetTotal: number
): (T & { finalDiscountAmt: number; finalSubtotal: number; tax: number; total: number })[] {
  const round2 = (val: number) => Math.round((val + Number.EPSILON) * 100) / 100;

  let subtotal = 0;
  let itemDiscountsTotal = 0;

  items.forEach(item => {
    const pct = item.manualDiscountPercentage !== undefined ? item.manualDiscountPercentage : (item.discountPercentage || 0);
    const itemGross = item.unitPrice * item.quantity;
    const itemDiscount = itemGross * (pct / 100);
    subtotal += itemGross;
    itemDiscountsTotal += itemDiscount;
  });

  subtotal = round2(subtotal);
  itemDiscountsTotal = round2(itemDiscountsTotal);
  const subtotalAfterItemDiscounts = round2(subtotal - itemDiscountsTotal);
  const extraDiscount = Math.max(0, totalDiscount - itemDiscountsTotal);

  const rawItems = items.map(item => {
    const pct = item.manualDiscountPercentage !== undefined ? item.manualDiscountPercentage : (item.discountPercentage || 0);
    const itemGross = item.unitPrice * item.quantity;
    const itemManualDiscount = itemGross * (pct / 100);
    const itemNetBeforeGlobal = itemGross - itemManualDiscount;
    const itemGlobalDiscount = subtotalAfterItemDiscounts > 0 ? extraDiscount * (itemNetBeforeGlobal / subtotalAfterItemDiscounts) : 0;
    const rawDiscount = itemManualDiscount + itemGlobalDiscount;

    return {
      item,
      itemGross,
      rawDiscount
    };
  });

  // Step 1: Assign and adjust rounded discounts to ensure Sum(discount) === totalDiscount exactly
  let assignedDiscounts = rawItems.map(ri => round2(ri.rawDiscount));
  let sumAssignedDiscounts = assignedDiscounts.reduce((s, v) => s + v, 0);
  let discountDiff = round2(totalDiscount - sumAssignedDiscounts);

  if (discountDiff !== 0 && rawItems.length > 0) {
    const step = discountDiff > 0 ? 0.01 : -0.01;
    let iterations = Math.round(Math.abs(discountDiff) * 100);
    
    for (let i = 0; i < rawItems.length && iterations > 0; i++) {
      const idx = rawItems.length - 1 - i;
      const target = round2(assignedDiscounts[idx] + step);
      if (target >= 0 && target <= rawItems[idx].itemGross) {
        assignedDiscounts[idx] = target;
        iterations--;
      }
    }
  }

  // Step 2: Calculate item-level bases and unadjusted taxes
  const itemBases = rawItems.map((ri, idx) => round2(ri.itemGross - assignedDiscounts[idx]));
  let assignedTaxes = itemBases.map(base => round2(base * 0.16));
  let sumAssignedTaxes = assignedTaxes.reduce((s, v) => s + v, 0);
  let taxDiff = round2(targetTax - sumAssignedTaxes);

  // Step 3: Adjust taxes to ensure Sum(tax) === targetTax and keep within SAT tolerance
  if (taxDiff !== 0 && rawItems.length > 0) {
    const step = taxDiff > 0 ? 0.01 : -0.01;
    let iterations = Math.round(Math.abs(taxDiff) * 100);

    for (let i = 0; i < rawItems.length && iterations > 0; i++) {
      const idx = rawItems.length - 1 - i;
      const base = itemBases[idx];
      const unadjusted = round2(base * 0.16);
      const target = round2(assignedTaxes[idx] + step);
      if (Math.abs(target - unadjusted) <= 0.015) {
        assignedTaxes[idx] = target;
        iterations--;
      }
    }
  }

  // Step 4: Map back to T with extra fields
  return rawItems.map((ri, idx) => {
    const finalDiscountAmt = assignedDiscounts[idx];
    const finalSubtotal = itemBases[idx];
    const itemTax = assignedTaxes[idx];
    const itemTotal = round2(finalSubtotal + itemTax);

    return {
      ...ri.item,
      finalDiscountAmt,
      finalSubtotal,
      tax: itemTax,
      total: itemTotal
    };
  });
}

/**
 * Sanitizes a line-item discount percentage. Legacy ERP migrations sometimes stored
 * scaled amounts (> 100) in `discountPercentage`, which would otherwise produce
 * negative line totals and multi-million peso discounts in the UI.
 */
export function getSafeItemDiscountPercentage(discountPercentage: unknown): number {
  const pct = Number(discountPercentage);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return 0;
  return pct;
}

export function getSafeItemLineTotal(item: {
  quantity?: unknown;
  unitPrice?: unknown;
  discountPercentage?: unknown;
}): number {
  const qty = Number(item.quantity) || 0;
  const price = Number(item.unitPrice) || 0;
  const pct = getSafeItemDiscountPercentage(item.discountPercentage);
  return Math.round((qty * price * (1 - pct / 100) + Number.EPSILON) * 100) / 100;
}

/**
 * Computes display totals for sales documents (`remisiones`, `facturas`) while guarding
 * against corrupted legacy `discountPercentage > 100` values and net-already-stored subtotals.
 */
export function computeSalesDocumentDisplayTotals(doc: {
  items?: Array<{ quantity?: unknown; unitPrice?: unknown; discountPercentage?: unknown }>;
  subtotal?: unknown;
  totalDiscount?: unknown;
  tax?: unknown;
  totalAmount?: unknown;
}) {
  const items = Array.isArray(doc.items) ? doc.items : [];
  const grossSubtotal = items.reduce(
    (sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0),
    0
  );
  const safeItemDiscount = items.reduce((sum, item) => {
    const pct = getSafeItemDiscountPercentage(item.discountPercentage);
    return sum + (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0) * (pct / 100);
  }, 0);

  const hasStoredSubtotal = doc.subtotal !== undefined && doc.subtotal !== null;
  const displaySubtotal = hasStoredSubtotal ? Number(doc.subtotal) || 0 : grossSubtotal;
  const hasExplicitDiscount = doc.totalDiscount !== undefined && doc.totalDiscount !== null;

  let displayDiscount = hasExplicitDiscount ? Number(doc.totalDiscount) || 0 : safeItemDiscount;

  // If subtotal + tax already equals totalAmount, stored subtotal is already net;
  // do not display a synthetic item-level discount unless explicitly saved in totalDiscount.
  if (
    !hasExplicitDiscount &&
    hasStoredSubtotal &&
    doc.totalAmount !== undefined &&
    doc.totalAmount !== null
  ) {
    const storedTax =
      doc.tax !== undefined && doc.tax !== null ? Number(doc.tax) || 0 : displaySubtotal * 0.16;
    const storedTotal = Number(doc.totalAmount) || 0;
    if (Math.abs(displaySubtotal + storedTax - storedTotal) < 0.05) {
      displayDiscount = 0;
    }
  }

  const taxableSubtotal = Math.max(0, displaySubtotal - displayDiscount);
  const displayTax =
    doc.tax !== undefined && doc.tax !== null ? Number(doc.tax) || 0 : taxableSubtotal * 0.16;
  const displayTotal =
    doc.totalAmount !== undefined && doc.totalAmount !== null
      ? Number(doc.totalAmount) || 0
      : taxableSubtotal + displayTax;

  return {
    displaySubtotal,
    displayDiscount,
    displayTax,
    displayTotal,
  };
}
