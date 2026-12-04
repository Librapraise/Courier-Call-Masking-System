import { NextRequest, NextResponse } from 'next/server'
import { createClient, supabaseAdmin } from '@/lib/supabase/server'
import { isStaffUser } from '@/lib/auth/roles'
import { formatPhoneForStorage } from '@/lib/utils/phone'

function phoneKey(raw: string | null | undefined): string {
  const digits = (raw || '').replace(/\D/g, '')
  if (digits.length >= 9) {
    return digits.slice(-9)
  }
  return digits
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single()

    if (!isStaffUser(user, profile)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const selectedPhoneParam = request.nextUrl.searchParams.get('phone')

    // Fetch recent WhatsApp messages + CRM customers for display name enrichment
    const [repliesRes, crmCustRes, legacyCustRes] = await Promise.all([
      supabaseAdmin
        .from('whatsapp_replies')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseAdmin
        .from('crm_customers')
        .select('id, address_name, phone_number, city, telegram_handle, total_orders')
        .limit(1000),
      supabaseAdmin
        .from('customers')
        .select('id, name, phone_number')
        .limit(1000)
    ])

    if (repliesRes.error) {
      return NextResponse.json({ error: repliesRes.error.message }, { status: 500 })
    }

    // Build customer lookup map by last 9 digits
    const customerByKey = new Map<string, { name: string; city?: string; telegram_handle?: string; total_orders?: number; phone_number: string }>()
    for (const c of legacyCustRes.data || []) {
      const k = phoneKey(c.phone_number)
      if (k && !customerByKey.has(k)) {
        customerByKey.set(k, {
          name: c.name || c.phone_number,
          phone_number: c.phone_number
        })
      }
    }
    for (const c of crmCustRes.data || []) {
      const k = phoneKey(c.phone_number)
      if (k) {
        customerByKey.set(k, {
          name: c.address_name || c.phone_number,
          city: c.city,
          telegram_handle: c.telegram_handle,
          total_orders: c.total_orders,
          phone_number: c.phone_number
        })
      }
    }

    const rows = repliesRes.data || []

    // Group into conversations by normalized 9-digit phone key
    const convMap = new Map<string, {
      phone_key: string
      phone_number: string
      display_name: string
      profile_name: string | null
      city?: string
      telegram_handle?: string
      total_orders?: number
      last_message: string
      last_message_at: string
      last_direction: 'incoming' | 'outbound'
      message_count: number
    }>()

    for (const row of rows) {
      const key = phoneKey(row.phone_number)
      if (!key) continue

      const isOutbound =
        row.direction === 'outbound' ||
        row.profile_name === '__OUTBOUND__'

      const cust = customerByKey.get(key)
      const normalizedPhone = formatPhoneForStorage(row.phone_number) || row.phone_number

      const existing = convMap.get(key)
      if (!existing) {
        const validProfileName = row.profile_name && row.profile_name !== '__OUTBOUND__' ? row.profile_name : null
        convMap.set(key, {
          phone_key: key,
          phone_number: normalizedPhone,
          display_name: cust?.name || validProfileName || normalizedPhone,
          profile_name: validProfileName,
          city: cust?.city,
          telegram_handle: cust?.telegram_handle,
          total_orders: cust?.total_orders,
          last_message: row.message_body,
          last_message_at: row.created_at,
          last_direction: isOutbound ? 'outbound' : 'incoming',
          message_count: 1
        })
      } else {
        existing.message_count += 1
        if (!existing.profile_name && row.profile_name && row.profile_name !== '__OUTBOUND__') {
          existing.profile_name = row.profile_name
          if (existing.display_name === existing.phone_number) {
            existing.display_name = row.profile_name
          }
        }
      }
    }

    const conversations = Array.from(convMap.values()).sort(
      (a, b) => new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime()
    )

    // Group all messages by phone_key so the client can switch conversations instantly (0ms)
    const messagesByPhone: Record<string, any[]> = {}
    for (const r of rows) {
      const key = phoneKey(r.phone_number)
      if (!key) continue
      if (!messagesByPhone[key]) messagesByPhone[key] = []
      messagesByPhone[key].push({
        id: r.id,
        phone_number: r.phone_number,
        profile_name: r.profile_name === '__OUTBOUND__' ? null : r.profile_name,
        message_body: r.message_body,
        direction: (r.direction === 'outbound' || r.profile_name === '__OUTBOUND__') ? 'outbound' : 'incoming',
        status: r.status || 'received',
        sent_by: r.sent_by || null,
        created_at: r.created_at
      })
    }
    for (const key of Object.keys(messagesByPhone)) {
      messagesByPhone[key].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      )
    }

    let messages: any[] = []
    if (selectedPhoneParam) {
      const targetKey = phoneKey(selectedPhoneParam)
      messages = messagesByPhone[targetKey] || []
    }

    return NextResponse.json({
      conversations,
      messages,
      messagesByPhone,
      customers: (crmCustRes.data || []).slice(0, 200).map(c => ({
        id: c.id,
        name: c.address_name,
        phone_number: formatPhoneForStorage(c.phone_number) || c.phone_number,
        city: c.city
      }))
    })
  } catch (err: any) {
    console.error('[API] /api/whatsapp/messages error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}
