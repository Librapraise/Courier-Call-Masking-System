import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient, supabaseAdmin } from '@/lib/supabase/server'
import { isStaffUser } from '@/lib/auth/roles'
import { formatPhoneForStorage } from '@/lib/utils/phone'

export async function POST(request: NextRequest) {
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

    const { to, body } = await request.json()
    const trimmedBody = (body || '').trim()
    if (!to || !trimmedBody) {
      return NextResponse.json({ error: 'Recipient phone number and message body are required' }, { status: 400 })
    }

    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim()
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim()
    const twilioPhone = process.env.TWILIO_PHONE_NUMBER?.split('#')[0].trim()
    const twilioWhatsAppNumber = (process.env.TWILIO_WHATSAPP_NUMBER?.split('#')[0].trim()) || twilioPhone

    if (!accountSid || !authToken || !twilioWhatsAppNumber) {
      return NextResponse.json({ error: 'Twilio WhatsApp credentials are not configured' }, { status: 500 })
    }

    const formattedTo = formatPhoneForStorage(to)
    if (!formattedTo) {
      return NextResponse.json({ error: 'Invalid recipient phone number' }, { status: 400 })
    }

    const fromFormatted = twilioWhatsAppNumber.startsWith('whatsapp:')
      ? twilioWhatsAppNumber
      : `whatsapp:${twilioWhatsAppNumber}`
    const toFormatted = `whatsapp:${formattedTo}`

    const client = twilio(accountSid, authToken)
    const twilioMsg = await client.messages.create({
      from: fromFormatted,
      to: toFormatted,
      body: trimmedBody
    })

    // Save outbound message to whatsapp_replies (try extended schema first, fallback to base schema)
    const baseInsert = {
      phone_number: formattedTo,
      message_body: trimmedBody,
      message_sid: twilioMsg.sid
    }

    let savedRecord: any = null
    const { data: extData, error: extErr } = await supabaseAdmin
      .from('whatsapp_replies')
      .insert({
        ...baseInsert,
        profile_name: user.user_metadata?.full_name || user.email || 'Agent',
        direction: 'outbound',
        status: 'sent',
        sent_by: user.email || user.id
      })
      .select('*')
      .single()

    if (extErr) {
      // Fallback if direction/status/sent_by columns have not been migrated yet
      const { data: fallbackData, error: fallbackErr } = await supabaseAdmin
        .from('whatsapp_replies')
        .insert({
          ...baseInsert,
          profile_name: '__OUTBOUND__'
        })
        .select('*')
        .single()

      if (fallbackErr) {
        console.warn('[API] /api/whatsapp/send - Saved to Twilio but DB insert failed:', fallbackErr.message)
      } else {
        savedRecord = {
          ...fallbackData,
          direction: 'outbound',
          status: 'sent',
          profile_name: null
        }
      }
    } else {
      savedRecord = extData
    }

    return NextResponse.json({
      success: true,
      sid: twilioMsg.sid,
      message: savedRecord || {
        id: twilioMsg.sid,
        phone_number: formattedTo,
        message_body: trimmedBody,
        direction: 'outbound',
        status: 'sent',
        created_at: new Date().toISOString()
      }
    })
  } catch (err: any) {
    console.error('[API] /api/whatsapp/send error:', err)
    return NextResponse.json(
      { error: err?.message || 'Failed to send WhatsApp message' },
      { status: 500 }
    )
  }
}
