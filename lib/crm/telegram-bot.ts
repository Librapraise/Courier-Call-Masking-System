/**
 * Telegram Bot API client and message formatting utilities.
 */

export interface TelegramSendMessageOptions {
  chat_id: number | string
  text: string
  parse_mode?: 'Markdown' | 'HTML'
  reply_markup?: any
}

export async function sendTelegramMessage(
  token: string,
  options: TelegramSendMessageOptions
): Promise<boolean> {
  if (!token) {
    console.warn('[TelegramBot] TELEGRAM_BOT_TOKEN is not configured.')
    return false
  }

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options)
    })

    const data = await res.json()
    if (!data.ok) {
      console.warn('[TelegramBot] Send message warning:', data.description)
      // If failed due to Markdown parse / entity error, retry immediately as plain text!
      if (
        options.parse_mode &&
        (data.description?.toLowerCase().includes('parse') ||
          data.description?.toLowerCase().includes('entity') ||
          data.description?.toLowerCase().includes('bad request'))
      ) {
        console.info('[TelegramBot] Retrying message as plain text without Markdown parse_mode...')
        const retryRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...options,
            parse_mode: undefined
          })
        })
        const retryData = await retryRes.json()
        if (retryData.ok) {
          return true
        }
        console.error('[TelegramBot] Plain text retry also failed:', retryData.description)
      }
      return false
    }
    return true
  } catch (err: any) {
    console.error('[TelegramBot] Fetch error:', err.message)
    return false
  }
}

export interface IngestionBatchSummary {
  totalProcessed: number
  totalCashToday: number
  totalDeductions: { productName: string; quantity: number; unit: string }[]
  recentDeliveries: { address: string; brand: string; price: number }[]
  crmUrl?: string
}

/**
 * Formats a clean, high-impact Telegram receipt message in Hebrew.
 */
export function formatBatchReceipt(summary: IngestionBatchSummary): string {
  const defaultBase = (process.env.NEXT_PUBLIC_APP_URL || 'https://www.couriercall.site').replace(/\/+$/, '')
  const crmLink = summary.crmUrl || `${defaultBase}/crm`

  // 100% Sterile Stealth Response — No strain names, addresses, or flagged keywords sent over Telegram Bot API!
  return (
    `⚡ *הסנכרון הושלם בהצלחה*\n` +
    `━━━━━━━━━━━━━━━━━━━━━\n` +
    `📥 *נקלטו למערכת:* ${summary.totalProcessed} פריטים\n` +
    `🕒 *שעה:* ${new Date().toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hour12: false })}\n` +
    `━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🔗 [פתח את הדשבורד לצפייה מלאה ומאובטחת](${crmLink})`
  )
}
