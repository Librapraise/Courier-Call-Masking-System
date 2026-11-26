import { supabaseAdmin } from '@/lib/supabase/server'
import { getIsraelDateString } from '@/lib/crm/date-utils'
import { getOrderPaymentInfo } from '@/lib/crm/parser'
import { sendTelegramMessage } from '@/lib/crm/telegram-bot'
import { getLocalProductCosts } from '@/lib/crm/product-costs'
import { parseBatchDepletionMessage, BatchDepletionReport } from '@/lib/crm/depletion-parser'
import { invalidateDashboardCache } from '@/lib/crm/cache'
import fs from 'fs'
import path from 'path'

export interface ExecuteDayCloseoutOptions {
  notes?: string
  closedBy?: string
  closedByName?: string
  inventoryDepletionText?: string
  callerTelegramId?: string | number
}

export interface DayCloseoutResult {
  success: boolean
  closeout: any
  courierBreakdown: any[]
  depletionReport?: BatchDepletionReport
  trueNetProfit?: number
  couriersNotified: number
  warehouseSent: number
  accountantSent: number
  error?: string
}

function getLocalDayCloseouts(): any[] {
  try {
    const filePath = path.join(process.cwd(), 'data', 'crm_day_closeouts.json')
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf-8')
      return JSON.parse(content) || []
    }
  } catch (e) {}
  return []
}

function saveLocalDayCloseout(record: any) {
  try {
    const dirPath = path.join(process.cwd(), 'data')
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true })
    }
    const filePath = path.join(dirPath, 'crm_day_closeouts.json')
    const existing = getLocalDayCloseouts()
    const updated = [record, ...existing.filter((x: any) => x.id !== record.id)].slice(0, 50)
    fs.writeFileSync(filePath, JSON.stringify(updated, null, 2), 'utf-8')
  } catch (e) {}
}

export async function executeDayCloseout(options: ExecuteDayCloseoutOptions): Promise<DayCloseoutResult> {
  const {
    notes = '',
    closedBy = 'system',
    closedByName = 'מנהל משמרת',
    inventoryDepletionText,
    callerTelegramId
  } = options

  // 1. Determine active shift start
  let latestCloseout: any = null
  try {
    const { data: dbCo } = await supabaseAdmin
      .from('crm_day_closeouts')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (dbCo) latestCloseout = dbCo
  } catch (coErr) {}

  if (!latestCloseout) {
    const localCo = getLocalDayCloseouts()
    if (localCo.length > 0) latestCloseout = localCo[0]
  }

  const shiftStart = latestCloseout
    ? (latestCloseout.shift_end || latestCloseout.created_at)
    : null

  const shiftEnd = new Date().toISOString()

  // 2. Fetch all orders belonging to this active shift
  let closeoutOrdersQuery = supabaseAdmin
    .from('crm_orders')
    .select(`
      id, total_price, courier_id, city, address, raw_message, is_settled, order_date, payment_method, is_prepaid,
      crm_customers:customer_id (address_name, city),
      crm_couriers (id, name, phone_number, telegram_id)
    `)

  if (shiftStart) {
    closeoutOrdersQuery = closeoutOrdersQuery.gt('order_date', shiftStart).lte('order_date', shiftEnd)
  } else {
    closeoutOrdersQuery = closeoutOrdersQuery.lte('order_date', shiftEnd).eq('is_settled', false)
  }

  const { data: shiftOrders } = await closeoutOrdersQuery
  let orders = shiftOrders || []

  // Fallback: If 0 orders found after shiftStart, check if there are any unsettled orders from the last 24h
  if (orders.length === 0) {
    const past24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const { data: fallbackOrders } = await supabaseAdmin
      .from('crm_orders')
      .select(`
        id, total_price, courier_id, city, address, raw_message, is_settled, order_date, payment_method, is_prepaid,
        crm_customers:customer_id (address_name, city),
        crm_couriers (id, name, phone_number, telegram_id)
      `)
      .gte('order_date', past24h)
      .eq('is_settled', false)
    if (fallbackOrders && fallbackOrders.length > 0) {
      orders = fallbackOrders
    }
  }

  const totalOrders = orders.length

  // 3. Fetch full courier roster to guarantee telegram_id resolution
  const { data: fullCourierRoster } = await supabaseAdmin
    .from('crm_couriers')
    .select('id, name, phone_number, telegram_id')

  const couriersById = new Map<string, any>()
  for (const c of fullCourierRoster || []) {
    couriersById.set(c.id, c)
  }

  // 4. Fetch intermediate settlements in this shift
  let settlementsQuery = supabaseAdmin
    .from('cash_settlements')
    .select('courier_id, courier_pay, bonus_amount, notes, gross_collected, amount_received, net_expected')
    .eq('status', 'SETTLED')

  if (shiftStart) {
    settlementsQuery = settlementsQuery.gt('created_at', shiftStart).lte('created_at', shiftEnd)
  } else {
    settlementsQuery = settlementsQuery.lte('created_at', shiftEnd)
  }

  const { data: shiftSettlements } = await settlementsQuery

  const settledPayByCourier = new Map<string, { totalPay: number; totalBonus: number; count: number }>()
  for (const s of shiftSettlements || []) {
    if (s.courier_id && !s.notes?.includes('סגירת יום רשמית')) {
      const prev = settledPayByCourier.get(s.courier_id) || { totalPay: 0, totalBonus: 0, count: 0 }
      settledPayByCourier.set(s.courier_id, {
        totalPay: prev.totalPay + (Number(s.courier_pay) || 0),
        totalBonus: prev.totalBonus + (Number(s.bonus_amount) || 0),
        count: prev.count + 1
      })
    }
  }

  // 5. Build per-courier breakdown
  const STANDARD_FEE = 100
  const BAT_YAM_FEE = 50

  const courierMap = new Map<string, {
    courier_id: string
    courier_name: string
    courier_phone?: string
    courier_telegram_id?: number | string | null
    orders_count: number
    gross_collected: number
    cash_collected: number
    bit_collected: number
    atm_code_collected?: number
    standard_count: number
    bat_yam_count: number
    courier_fee: number
    bonus: number
    net_to_safe: number
  }>()

  for (const o of orders) {
    const cObj = (o as any).crm_couriers
    const cId = cObj?.id || o.courier_id || 'unassigned'
    const rosterMatch = couriersById.get(cId)
    const cName = rosterMatch?.name || cObj?.name || (cId === 'unassigned' ? 'ללא שליח משובץ' : 'שליח')
    const cTgId = rosterMatch?.telegram_id ?? cObj?.telegram_id ?? null
    const cPhone = rosterMatch?.phone_number ?? cObj?.phone_number

    if (!courierMap.has(cId)) {
      courierMap.set(cId, {
        courier_id: cId,
        courier_name: cName,
        courier_phone: cPhone,
        courier_telegram_id: cTgId,
        orders_count: 0,
        gross_collected: 0,
        cash_collected: 0,
        bit_collected: 0,
        atm_code_collected: 0,
        standard_count: 0,
        bat_yam_count: 0,
        courier_fee: 0,
        bonus: 0,
        net_to_safe: 0
      })
    }

    const entry = courierMap.get(cId)!
    entry.orders_count += 1
    const price = Number(o.total_price) || 0
    const payInfo = getOrderPaymentInfo(o)
    const isSplit = payInfo.paymentMethod === 'SPLIT' || Boolean(payInfo.isSplit)
    const isAtmCode = payInfo.paymentMethod === 'ATM_CODE'
    const isBitCredit = (payInfo.isPrepaid && !isAtmCode) || (isSplit && (payInfo.bitAmount || 0) > 0)
    const physicalCash = payInfo.isPrepaid ? 0 : (isSplit ? payInfo.cashToCollect : price)
    const bitCash = isSplit ? (payInfo.bitAmount || 0) : (isBitCredit ? price : 0)

    entry.gross_collected += price
    entry.cash_collected += physicalCash
    if (bitCash > 0) {
      entry.bit_collected += bitCash
    }
    if (isAtmCode) {
      entry.atm_code_collected = (entry.atm_code_collected || 0) + price
    }

    const hasSettlements = settledPayByCourier.has(cId)
    if (cId !== 'unassigned') {
      if (!hasSettlements || !o.is_settled) {
        const combined = [
          o.city || '',
          o.address || '',
          (o as any).crm_customers?.city || '',
          (o as any).crm_customers?.address_name || '',
          (o as any).raw_message || ''
        ].join(' ').toLowerCase()

        const isBatYam =
          combined.includes('בת ים') ||
          combined.includes('בת-ים') ||
          combined.includes('בתים') ||
          combined.includes('יוספטל') ||
          combined.includes('יוסף טל') ||
          combined.includes('בלפור') ||
          combined.includes('הקוממיות') ||
          combined.includes('bat yam') ||
          combined.includes('bat-yam') ||
          combined.includes('batyam') ||
          combined.includes('yoseftal')

        if (isBatYam) {
          entry.bat_yam_count += 1
          entry.courier_fee += BAT_YAM_FEE
        } else {
          entry.standard_count += 1
          entry.courier_fee += STANDARD_FEE
        }
      }
    }
  }

  let totalGross = 0
  let totalPhysicalCash = 0
  let totalAtmCodeCash = 0
  let totalBitCredit = 0
  let totalCourierPay = 0
  let totalBonus = 0
  const courierBreakdown: any[] = []

  courierMap.forEach((entry) => {
    const settledInfo = settledPayByCourier.get(entry.courier_id)
    if (settledInfo) {
      entry.courier_fee += settledInfo.totalPay
      entry.bonus = settledInfo.totalBonus
    }
    entry.net_to_safe = Math.max(0, entry.cash_collected - entry.courier_fee)
    totalGross += entry.gross_collected
    totalPhysicalCash += entry.cash_collected
    totalAtmCodeCash += (entry.atm_code_collected || 0)
    totalBitCredit += entry.bit_collected
    totalCourierPay += entry.courier_fee
    totalBonus += (entry.bonus || 0)
    courierBreakdown.push(entry)
  })

  const totalNetToSafe = Math.max(0, totalPhysicalCash - totalCourierPay)
  const creditProviderBalance = totalBitCredit
  const totalOverallBusinessProfit = totalNetToSafe + totalAtmCodeCash + creditProviderBalance

  // 6. Handle Unified Inventory Depletion (if provided)
  let depletionReport: BatchDepletionReport | undefined = undefined
  let totalCostOfGoods = 0
  let trueNetProfit = totalOverallBusinessProfit

  if (inventoryDepletionText && inventoryDepletionText.trim()) {
    try {
      const activeCosts = getLocalProductCosts()
      const { data: prodsData } = await supabaseAdmin
        .from('products')
        .select('id, name, category, unit, stock_on_hand, min_stock_alert, aliases, cost_per_unit')

      const prodsList = (prodsData || []).map((p: any) => {
        const dbCost = Number(p.cost_per_unit) || 0
        const overrideCost = Number(activeCosts[p.id] ?? activeCosts[p.name]) || 0
        return {
          ...p,
          cost_per_unit: overrideCost > 0 ? overrideCost : dbCost
        }
      })

      depletionReport = parseBatchDepletionMessage(inventoryDepletionText, prodsList)
      totalCostOfGoods = depletionReport.totalCostOfGoods
      trueNetProfit = totalOverallBusinessProfit - totalCostOfGoods
      depletionReport.netRegisterTotal = totalOverallBusinessProfit
      depletionReport.totalRevenueToday = totalOverallBusinessProfit
      depletionReport.totalGrossProfit = trueNetProfit

      // Execute product stock deductions and transaction logging in parallel
      const updatePromises = depletionReport.items.map(async (item) => {
        if (!item.matchedProductId) return
        await Promise.all([
          supabaseAdmin
            .from('products')
            .update({
              stock_on_hand: item.newStock,
              updated_at: new Date().toISOString()
            })
            .eq('id', item.matchedProductId),
          supabaseAdmin
            .from('inventory_transactions')
            .insert({
              product_id: item.matchedProductId,
              quantity: -Math.abs(item.quantity),
              reason: 'END_OF_DAY_DEPLETION',
              notes: `סגירת יום ופריקת מלאי: ${item.quantity}${item.unit} (${item.costPerUnit > 0 ? `₪${item.costPerUnit}/יח׳` : 'ללא עלות'})`
            })
        ])
      })

      await Promise.all(updatePromises)
    } catch (depErr) {
      console.warn('[executeDayCloseout] Error processing inventory depletion:', depErr)
    }
  }

  // 7. Mark shift orders as settled
  await supabaseAdmin
    .from('crm_orders')
    .update({ is_settled: true })
    .lte('order_date', shiftEnd)

  // 7b. Deactivate legacy customer assignments
  try {
    await supabaseAdmin
      .from('customers')
      .update({ is_active: false, assigned_courier_id: null })
      .eq('is_active', true)
  } catch (custClearErr) {}

  // 8. Record settlements for each courier in cash_settlements
  for (const cEntry of courierBreakdown) {
    if (cEntry.courier_id !== 'unassigned') {
      try {
        await supabaseAdmin.from('cash_settlements').insert({
          courier_id: cEntry.courier_id,
          total_collected: cEntry.gross_collected,
          gross_collected: cEntry.gross_collected,
          courier_pay: cEntry.courier_fee,
          bonus_amount: cEntry.bonus,
          net_expected: cEntry.net_to_safe,
          amount_received: cEntry.net_to_safe,
          status: 'SETTLED',
          notes: `סגירת יום רשמית (${cEntry.orders_count} משלוחים | עמלה: ₪${cEntry.courier_fee}${cEntry.bonus > 0 ? ` [כולל ₪${cEntry.bonus} בונוס]` : ''}${cEntry.bit_collected > 0 ? ` [ביט: ₪${cEntry.bit_collected}]` : ''} | נטו לכספת: ₪${cEntry.net_to_safe})`
        })
      } catch (e) {}
    }
  }

  // 9. Format notes string incorporating financial totals
  let combinedNotes = notes ? notes.trim() : 'סגירת יום מוצלחת'
  if (totalCostOfGoods > 0) {
    combinedNotes += ` (נטו קופה: ₪${totalOverallBusinessProfit.toLocaleString()} | עלות סחורה: ₪${totalCostOfGoods.toLocaleString()} | רווח נקי אמיתי: ₪${trueNetProfit.toLocaleString()})`
  } else {
    combinedNotes += ` (רווח: ₪${totalOverallBusinessProfit.toLocaleString()})`
  }

  // 10. Save the Day Closeout record
  const closeoutRecord: any = {
    id: crypto.randomUUID(),
    closeout_date: getIsraelDateString(),
    shift_start: shiftStart,
    shift_end: shiftEnd,
    total_orders: totalOrders,
    gross_collected: totalGross,
    total_physical_cash: totalPhysicalCash,
    total_atm_code_cash: totalAtmCodeCash,
    total_bit_credit: totalBitCredit,
    credit_provider_balance: creditProviderBalance,
    total_courier_pay: totalCourierPay,
    total_bonus: totalBonus,
    net_to_safe: totalNetToSafe,
    courier_breakdown: courierBreakdown,
    notes: combinedNotes,
    closed_by: closedBy,
    closed_by_name: closedByName,
    created_at: shiftEnd
  }

  let { error: insertErr } = await supabaseAdmin
    .from('crm_day_closeouts')
    .insert(closeoutRecord)

  if (insertErr) {
    // Fallback if DB table has base schema
    await supabaseAdmin
      .from('crm_day_closeouts')
      .insert({
        id: closeoutRecord.id,
        closeout_date: closeoutRecord.closeout_date,
        shift_start: closeoutRecord.shift_start,
        shift_end: closeoutRecord.shift_end,
        total_orders: closeoutRecord.total_orders,
        gross_collected: closeoutRecord.gross_collected,
        total_courier_pay: closeoutRecord.total_courier_pay,
        total_bonus: closeoutRecord.total_bonus,
        net_to_safe: closeoutRecord.net_to_safe,
        courier_breakdown: courierBreakdown,
        notes: closeoutRecord.notes,
        closed_by: closeoutRecord.closed_by,
        closed_by_name: closeoutRecord.closed_by_name,
        created_at: closeoutRecord.created_at
      })
  }

  saveLocalDayCloseout(closeoutRecord)
  invalidateDashboardCache()

  // 11. DISPATCH TELEGRAM MESSAGES
  const botToken = process.env.TELEGRAM_BOT_TOKEN || ''
  const closeDateFormatted = new Date(shiftEnd).toLocaleString('he-IL', {
    timeZone: 'Asia/Jerusalem',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  })
  const closeTimeFormatted = new Date(shiftEnd).toLocaleString('he-IL', {
    timeZone: 'Asia/Jerusalem',
    hour: '2-digit',
    minute: '2-digit'
  })

  let couriersNotified = 0
  let warehouseSent = 0
  let accountantSent = 0

  if (botToken) {
    // 11a. Send individual shift settlements to EACH courier
    for (const cEntry of courierBreakdown) {
      if (cEntry.courier_id !== 'unassigned' && cEntry.orders_count > 0) {
        const tgId = cEntry.courier_telegram_id || couriersById.get(cEntry.courier_id)?.telegram_id
        if (tgId) {
          const courierShiftMsg =
            `💵 *סגירת משמרת יומית — ${cEntry.courier_name}*\n` +
            `━━━━━━━━━━━━━━━━━━━━━\n` +
            `📅 *תאריך:* ${closeDateFormatted} • *שעה:* ${closeTimeFormatted}\n` +
            `📦 *משלוחים שביצעת במשמרת:* *${cEntry.orders_count}*\n` +
            (cEntry.standard_count > 0 ? `  • ${cEntry.standard_count} משלוחים רגילים × ₪${STANDARD_FEE} = ₪${cEntry.standard_count * STANDARD_FEE}\n` : '') +
            (cEntry.bat_yam_count > 0 ? `  • ${cEntry.bat_yam_count} משלוחי בת ים × ₪${BAT_YAM_FEE} = ₪${cEntry.bat_yam_count * BAT_YAM_FEE}\n` : '') +
            (cEntry.bonus > 0 ? `  • 🎁 בונוס: ₪${cEntry.bonus.toLocaleString()}\n` : '') +
            `\n💰 *סך גבייה במזומן מלקוחות:* ₪${cEntry.cash_collected.toLocaleString()}\n` +
            (cEntry.bit_collected > 0 ? `💳 *שולם מראש (ביט/אשראי):* ₪${cEntry.bit_collected.toLocaleString()} _(לא נגבה במזומן)_\n` : '') +
            (cEntry.atm_code_collected > 0 ? `🏧 *קוד כספומט:* ₪${cEntry.atm_code_collected.toLocaleString()} _(נמשך ע״י מחסנאי)_\n` : '') +
            `📊 *סה״כ עמלתך להיום:* ₪${cEntry.courier_fee.toLocaleString()}\n` +
            `━━━━━━━━━━━━━━━━━━━━━\n` +
            `📥 *עליך למסור למחסנאי במעטפה:* *₪${cEntry.net_to_safe.toLocaleString()}*\n\n` +
            `🙏 תודה רבה על העבודה המסורה היום!`

          try {
            const ok = await sendTelegramMessage(botToken, {
              chat_id: tgId,
              text: courierShiftMsg,
              parse_mode: 'Markdown'
            })
            if (ok) couriersNotified++
          } catch (cErr) {
            console.warn(`[executeDayCloseout] Courier telegram send failed for ${cEntry.courier_name}:`, cErr)
          }
        }
      }
    }

    // 11b. Build courier summary cards for Warehouse & Accounting reports
    const courierWarehouseCards = courierBreakdown
      .filter(c => c.courier_id !== 'unassigned')
      .map(c => {
        const batYamStr = c.bat_yam_count > 0 ? `(כולל ${c.bat_yam_count} בת ים × ₪50)` : ''
        const bonusStr = c.bonus > 0 ? `(כולל ₪${c.bonus.toLocaleString()} בונוס)` : ''
        const detailsStr = [batYamStr, bonusStr].filter(Boolean).join(' ')
        const bitNote = c.bit_collected > 0 ? `  ▫️ שולם בביט: ₪${c.bit_collected.toLocaleString()} (בסליקה)\n` : ''
        const atmNote = (c.atm_code_collected || 0) > 0 ? `  ▫️ שולם בקוד משיכה: ₪${c.atm_code_collected.toLocaleString()} (נמשך ע״י מחסנאי)\n` : ''
        return (
          `🛵 *${c.courier_name}* • ${c.orders_count} משלוחים${detailsStr ? ` ${detailsStr}` : ''}\n` +
          `  ▫️ גבייה ברוטו: ₪${c.gross_collected.toLocaleString()}\n` +
          bitNote +
          atmNote +
          `  ▫️ מזומן פיזי שנגבה: ₪${c.cash_collected.toLocaleString()}\n` +
          `  ▫️ עמלת שליח: ₪${c.courier_fee.toLocaleString()}\n` +
          `  📥 *מעטפה לגבייה לכספת: ₪${c.net_to_safe.toLocaleString()}*`
        )
      })
      .join('\n\n') || 'ללא פעילות שליחים'

    // Build inventory section text if depleted
    let inventorySection = ''
    if (depletionReport && depletionReport.items.length > 0) {
      inventorySection =
        `━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🌿 *פריקת מלאי סוף יום:*\n` +
        depletionReport.items
          .map((item, idx) => {
            const unitLabel = item.unit === 'g' ? 'גרם' : 'יח׳'
            return `${idx + 1}. *${item.matchedProductName}* — ${item.quantity} ${unitLabel} (נותרו: ${item.newStock} ${unitLabel})`
          })
          .join('\n') +
        `\n\n` +
        (totalCostOfGoods > 0 ? `📉 *עלות סחורה שנמכרה (COGS):* *₪${totalCostOfGoods.toLocaleString()}*\n` : '') +
        `💎 *רווח נקי אמיתי לאחר עלות סחורה:* *₪${trueNetProfit.toLocaleString()}*\n`
    }

    // Message to Warehouseman & Admins (Comprehensive Z-Report)
    const warehouseMessage =
      `🌙 *דוח סגירת יום וכספת | דוח Z*\n` +
      `📅 *תאריך:* ${closeDateFormatted} • *שעה:* ${closeTimeFormatted}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📦 *סיכום סבב משלוחים:*\n` +
      `▫️ סה״כ משלוחים שסופקו: *${totalOrders}*\n` +
      `▫️ מחזור מכירות כללי: *₪${totalGross.toLocaleString()}*\n` +
      `  ▫️ גביית מזומן פיזי משליחים: *₪${totalPhysicalCash.toLocaleString()}*\n` +
      (totalAtmCodeCash > 0 ? `  ▫️ מזומן שנמשך בקוד כספומט (אצל מחסנאי): *₪${totalAtmCodeCash.toLocaleString()}*\n` : '') +
      `  ▫️ שולם מראש בביט / אשראי: *₪${totalBitCredit.toLocaleString()}*\n` +
      `▫️ סך עמלות שליחים ששולמו: *₪${totalCourierPay.toLocaleString()}*\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📋 *פירוט מעטפות מזומן לגבייה מכל שליח:*\n\n` +
      `${courierWarehouseCards}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `💵 *סך נטו מזומן ממעטפות שליחים:*\n` +
      `💰 *₪${totalNetToSafe.toLocaleString()}*\n` +
      (totalAtmCodeCash > 0 ? (
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `🏧 *מזומן שנמשך בקוד משיכה (אצל המחסנאי):*\n` +
        `💰 *₪${totalAtmCodeCash.toLocaleString()}*\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `🔒 *סה״כ מזומן פיזי בכספת (שליחים + מחסנאי):*\n` +
        `💰 *₪${(totalNetToSafe + totalAtmCodeCash).toLocaleString()}*\n`
      ) : '') +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `📱 *יתרה אצל ספק אשראי / ביט (טרם נמשך):*\n` +
      `💳 *₪${totalBitCredit.toLocaleString()}*\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `🏦 *סה״כ סכום כסף נטו בקופה:*\n` +
      `💎 *₪${totalOverallBusinessProfit.toLocaleString()}*\n` +
      inventorySection +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      (notes && notes.trim() ? `📝 *הערות מנהל משמרת:*\n${notes.trim()}\n\n━━━━━━━━━━━━━━━━━━━━━\n` : '') +
      `🔒 *חובה על המחסנאי לוודא קבלת כל המעטפות במזומן והפקדת כל הכספים (כולל משיכות כספומט) בכספת.*`

    // Message to Accounting Manager
    const courierAccountantCards = courierBreakdown
      .filter(c => c.courier_id !== 'unassigned')
      .map(c => {
        const batYamStr = c.bat_yam_count > 0 ? ` (כולל ${c.bat_yam_count} בת ים × ₪50)` : ''
        const bonusStr = c.bonus > 0 ? ` (כולל ₪${c.bonus.toLocaleString()} בונוס)` : ''
        const bitNote = c.bit_collected > 0 ? `  ▫️ מתוכם בביט/סליקה: ₪${c.bit_collected.toLocaleString()}\n` : ''
        const atmNote = (c.atm_code_collected || 0) > 0 ? `  ▫️ מתוכם בקוד משיכה: ₪${c.atm_code_collected.toLocaleString()} (אצל מחסנאי)\n` : ''
        return (
          `🛵 *${c.courier_name}* • ${c.orders_count} משלוחים\n` +
          `  ▫️ מחזור ברוטו: ₪${c.gross_collected.toLocaleString()}\n` +
          bitNote +
          atmNote +
          `  ▫️ עמלת שליח: ₪${c.courier_fee.toLocaleString()}${batYamStr}${bonusStr}\n` +
          `  💵 *נטו מזומן לכספת: ₪${c.net_to_safe.toLocaleString()}*`
        )
      })
      .join('\n\n') || 'ללא פעילות שליחים'

    const accountantMessage =
      `📊 *דוח יומי פיננסי — הנהלת חשבונות | דוח Z*\n` +
      `📅 *תאריך:* ${closeDateFormatted} • *שעה:* ${closeTimeFormatted}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📈 *סיכום פיננסי יומי:*\n` +
      `▫️ סה״כ הזמנות שנמסרו: *${totalOrders}*\n` +
      `▫️ מחזור מכירות כולל: *₪${totalGross.toLocaleString()}*\n` +
      `  ▫️ תקבולים במזומן (שליחים): *₪${totalPhysicalCash.toLocaleString()}*\n` +
      (totalAtmCodeCash > 0 ? `  ▫️ תקבולים בקוד משיכה (מחסנאי): *₪${totalAtmCodeCash.toLocaleString()}*\n` : '') +
      `  ▫️ תקבולים בסליקה / ביט: *₪${totalBitCredit.toLocaleString()}*\n` +
      `▫️ הוצאות עמלות שליחים: *₪${totalCourierPay.toLocaleString()}*\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `👥 *פירוט הכנסות ועמלות לפי שליח:*\n\n` +
      `${courierAccountantCards}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `💵 *נטו מזומן ממעטפות שליחים:*\n` +
      `💰 *₪${totalNetToSafe.toLocaleString()}*\n` +
      (totalAtmCodeCash > 0 ? (
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `🏧 *מזומן שנמשך בקוד משיכה (אצל מחסנאי):*\n` +
        `💰 *₪${totalAtmCodeCash.toLocaleString()}*\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `🔒 *סה״כ מזומן פיזי בכספת:*\n` +
        `💰 *₪${(totalNetToSafe + totalAtmCodeCash).toLocaleString()}*\n`
      ) : '') +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `📱 *יתרה לגבייה מספק אשראי / ביט:*\n` +
      `💳 *₪${totalBitCredit.toLocaleString()}*\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `🏦 *סה״כ סכום כסף נטו בקופה:*\n` +
      `💎 *₪${totalOverallBusinessProfit.toLocaleString()}*\n` +
      inventorySection +
      `━━━━━━━━━━━━━━━━━━━━━\n\n` +
      (notes && notes.trim() ? `📝 *הערות מנהל:*\n${notes.trim()}\n\n━━━━━━━━━━━━━━━━━━━━━\n` : '') +
      `✅ *סטטוס משמרת:* סגירת יום הושלמה בהצלחה. הקופה אופסה ליום חדש.`

    // Resolve recipient Telegram IDs
    const warehouseTelegramIds = new Set<string>()
    const accountantTelegramIds = new Set<string>()

    const whEnv = (process.env.WAREHOUSE_TELEGRAM_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
    whEnv.forEach(id => warehouseTelegramIds.add(id))

    const adminIds = (process.env.ALLOWED_TELEGRAM_ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
    adminIds.forEach(id => warehouseTelegramIds.add(id))

    if (callerTelegramId) {
      warehouseTelegramIds.add(String(callerTelegramId).trim())
    }

    const accEnv = (process.env.ACCOUNTANT_TELEGRAM_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
    accEnv.forEach(id => accountantTelegramIds.add(id))

    try {
      const { data: allProfiles } = await supabaseAdmin.from('profiles').select('id, role, phone_number')
      const { data: authUsersList } = await supabaseAdmin.auth.admin.listUsers()

      for (const u of authUsersList?.users || []) {
        const metaRole = u.user_metadata?.role
        const metaTg = u.user_metadata?.telegram_id
        if (metaRole === 'warehouseman' && metaTg) {
          warehouseTelegramIds.add(String(metaTg).trim())
        }
        if (metaRole === 'accountant' && metaTg) {
          accountantTelegramIds.add(String(metaTg).trim())
        }
        if (metaRole === 'admin' && metaTg) {
          warehouseTelegramIds.add(String(metaTg).trim())
        }
      }

      for (const wp of allProfiles || []) {
        if (wp.role === 'warehouseman') {
          const cleanPhone = (wp.phone_number || '').replace(/\D/g, '')
          const matched = (fullCourierRoster || []).find(r => (r.phone_number || '').replace(/\D/g, '').endsWith(cleanPhone.slice(-9)))
          if (matched?.telegram_id) warehouseTelegramIds.add(String(matched.telegram_id).trim())
        }
        if (wp.role === 'accountant') {
          const cleanPhone = (wp.phone_number || '').replace(/\D/g, '')
          const matched = (fullCourierRoster || []).find(r => (r.phone_number || '').replace(/\D/g, '').endsWith(cleanPhone.slice(-9)))
          if (matched?.telegram_id) accountantTelegramIds.add(String(matched.telegram_id).trim())
        }
      }
    } catch (e) {}

    // Deduplicate so admins/warehouse don't receive duplicate accountant message
    for (const whId of warehouseTelegramIds) {
      accountantTelegramIds.delete(whId)
    }

    for (const whId of warehouseTelegramIds) {
      try {
        const ok = await sendTelegramMessage(botToken, {
          chat_id: whId,
          text: warehouseMessage,
          parse_mode: 'Markdown'
        })
        if (ok) warehouseSent++
      } catch (e) {}
    }

    for (const accId of accountantTelegramIds) {
      try {
        const ok = await sendTelegramMessage(botToken, {
          chat_id: accId,
          text: accountantMessage,
          parse_mode: 'Markdown'
        })
        if (ok) accountantSent++
      } catch (e) {}
    }
  }

  return {
    success: true,
    closeout: closeoutRecord,
    courierBreakdown,
    depletionReport,
    trueNetProfit,
    couriersNotified,
    warehouseSent,
    accountantSent
  }
}
