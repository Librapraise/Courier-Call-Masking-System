'use client'

import React, { useState, useEffect, useRef, useCallback } from 'react'
import { formatPhoneForDisplay } from '@/lib/utils/phone'

interface ConversationSummary {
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
}

interface ChatMessage {
  id: string
  phone_number: string
  profile_name: string | null
  message_body: string
  direction: 'incoming' | 'outbound'
  status?: string
  sent_by?: string | null
  created_at: string
}

interface CustomerOption {
  id: string
  name: string
  phone_number: string
  city?: string
}

export function WhatsAppChatView({ isRtl }: { isRtl: boolean }) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [messagesByPhone, setMessagesByPhone] = useState<Record<string, ChatMessage[]>>({})
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const [selectedPhone, setSelectedPhone] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [draftText, setDraftText] = useState('')
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showNewChat, setShowNewChat] = useState(false)
  const [newPhoneInput, setNewPhoneInput] = useState('')
  const [copiedWebhook, setCopiedWebhook] = useState(false)

  const messagesEndRef = useRef<HTMLDivElement | null>(null)

  const toPhoneKey = (raw: string | null | undefined) => {
    const digits = (raw || '').replace(/\D/g, '')
    return digits.length >= 9 ? digits.slice(-9) : digits
  }

  const selectedKey = toPhoneKey(selectedPhone)
  const messages = selectedKey ? (messagesByPhone[selectedKey] || []) : []

  const webhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/whatsapp/incoming`
      : 'https://www.couriercall.site/api/whatsapp/incoming'

  const fetchMessages = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await fetch('/api/whatsapp/messages')
      const data = await res.json()
      if (!res.ok) {
        if (!silent) setErrorMsg(data.error || 'Failed to load messages')
        return
      }
      setConversations(data.conversations || [])
      if (data.messagesByPhone) {
        setMessagesByPhone(data.messagesByPhone)
      }
      setCustomers(data.customers || [])
      if (data.conversations && data.conversations.length > 0) {
        setSelectedPhone(prev => prev || data.conversations[0].phone_number)
      }
    } catch (e: any) {
      if (!silent) setErrorMsg(e.message || 'Network error')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchMessages(false)
  }, [fetchMessages])

  // Auto-poll every 5s for live incoming WhatsApp replies
  useEffect(() => {
    const interval = setInterval(() => {
      fetchMessages(true)
    }, 5000)
    return () => clearInterval(interval)
  }, [fetchMessages])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [selectedKey, messages.length])

  const handleSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!selectedPhone || !draftText.trim() || sending) return

    const textToSend = draftText.trim()
    const key = toPhoneKey(selectedPhone)
    setSending(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: selectedPhone, body: textToSend })
      })
      const data = await res.json()
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to send message')
        return
      }
      setDraftText('')
      if (data.message && key) {
        setMessagesByPhone(prev => ({
          ...prev,
          [key]: [...(prev[key] || []), data.message]
        }))
      }
      fetchMessages(true)
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to send message')
    } finally {
      setSending(false)
    }
  }

  const handleStartNewChat = (phone: string) => {
    const cleaned = phone.trim()
    if (!cleaned) return
    setSelectedPhone(cleaned)
    setShowNewChat(false)
    setNewPhoneInput('')
  }

  const filteredConversations = conversations.filter(c => {
    if (!searchQuery.trim()) return true
    const q = searchQuery.toLowerCase()
    return (
      c.display_name.toLowerCase().includes(q) ||
      c.phone_number.toLowerCase().includes(q) ||
      (c.city && c.city.toLowerCase().includes(q)) ||
      c.last_message.toLowerCase().includes(q)
    )
  })

  const activeConv = conversations.find(
    c => c.phone_number === selectedPhone || c.phone_key === selectedPhone?.replace(/\D/g, '').slice(-9)
  )

  const formatTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleTimeString(isRtl ? 'he-IL' : 'en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jerusalem'
      })
    } catch {
      return ''
    }
  }

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString(isRtl ? 'he-IL' : 'en-GB', {
        day: '2-digit',
        month: '2-digit',
        timeZone: 'Asia/Jerusalem'
      })
    } catch {
      return ''
    }
  }

  return (
    <div className="space-y-4">
      {/* Twilio Webhook Setup Banner */}
      <div className="bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 rounded-2xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-2.5 text-xs">
          <span className="text-base">💬</span>
          <div>
            <span className="font-bold text-emerald-900 dark:text-emerald-200">
              {isRtl ? 'כתובת Webhook ישירה ל-Twilio (ללא צורך ב-Chatwoot):' : 'Direct Twilio WhatsApp Webhook URL (No Chatwoot needed):'}
            </span>{' '}
            <code className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/80 text-emerald-700 dark:text-emerald-300 font-mono text-[11px] border border-emerald-200/70 dark:border-emerald-800">
              {webhookUrl}
            </code>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard.writeText(webhookUrl)
            setCopiedWebhook(true)
            setTimeout(() => setCopiedWebhook(false), 2000)
          }}
          className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition shrink-0 cursor-pointer"
        >
          {copiedWebhook ? (isRtl ? 'הועתק!' : 'Copied!') : (isRtl ? 'העתק כתובת Webhook' : 'Copy Webhook URL')}
        </button>
      </div>

      {errorMsg && (
        <div className="bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 rounded-xl px-4 py-2.5 text-xs font-semibold flex items-center justify-between">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg(null)} className="font-bold cursor-pointer">✕</button>
        </div>
      )}

      {/* Main 2-Pane Chat Container */}
      <div className="bg-white dark:bg-[#141724] border border-slate-200/80 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden grid grid-cols-1 md:grid-cols-12 h-[640px]">
        {/* Conversations Sidebar */}
        <div className="md:col-span-4 border-b md:border-b-0 md:border-e border-slate-200 dark:border-slate-800 flex flex-col h-full min-h-0">
          <div className="p-3 border-b border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-bold text-sm text-slate-900 dark:text-white">
                {isRtl ? 'שיחות WhatsApp' : 'WhatsApp Conversations'} ({conversations.length})
              </h2>
              <button
                type="button"
                onClick={() => setShowNewChat(v => !v)}
                className="px-2.5 py-1 rounded-lg bg-[#4352E8] hover:bg-[#3644d0] text-white text-xs font-bold transition cursor-pointer"
              >
                {isRtl ? '+ שיחה חדשה' : '+ New Chat'}
              </button>
            </div>

            {showNewChat && (
              <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={newPhoneInput}
                    onChange={e => setNewPhoneInput(e.target.value)}
                    placeholder={isRtl ? 'מספר טלפון (למשל 050...)' : 'Phone (e.g. 050... or +972...)'}
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => handleStartNewChat(newPhoneInput)}
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold cursor-pointer"
                  >
                    {isRtl ? 'פתח' : 'Open'}
                  </button>
                </div>
                {customers.length > 0 && (
                  <select
                    onChange={e => {
                      if (e.target.value) handleStartNewChat(e.target.value)
                    }}
                    defaultValue=""
                    className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200"
                  >
                    <option value="">{isRtl ? 'או בחר לקוח מהרשימה...' : 'Or pick a CRM customer...'}</option>
                    {customers.map(c => (
                      <option key={c.id} value={c.phone_number}>
                        {c.name} ({formatPhoneForDisplay(c.phone_number)})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={isRtl ? 'חיפוש לפי שם, טלפון או הודעה...' : 'Search name, phone, or message...'}
              className="w-full px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#4352E8]/40"
            />
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/70">
            {loading && conversations.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                {isRtl ? 'טוען שיחות...' : 'Loading conversations...'}
              </div>
            ) : filteredConversations.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400 space-y-2">
                <p>{isRtl ? 'אין שיחות עדיין.' : 'No WhatsApp conversations yet.'}</p>
                <p className="text-[11px]">
                  {isRtl
                    ? 'לחץ על "+ שיחה חדשה" או המתן להודעות נכנסות מ-Twilio.'
                    : 'Click "+ New Chat" or wait for incoming messages from Twilio.'}
                </p>
              </div>
            ) : (
              filteredConversations.map(conv => {
                const isSelected =
                  selectedPhone === conv.phone_number ||
                  (selectedPhone && conv.phone_key === selectedPhone.replace(/\D/g, '').slice(-9))
                return (
                  <button
                    key={conv.phone_key}
                    type="button"
                    onClick={() => setSelectedPhone(conv.phone_number)}
                    className={`w-full text-start px-3.5 py-3 flex items-start gap-3 transition cursor-pointer ${
                      isSelected
                        ? 'bg-[#4352E8]/10 dark:bg-[#4352E8]/20'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="w-9 h-9 rounded-full bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 font-bold text-xs flex items-center justify-center shrink-0">
                      {conv.display_name.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-xs text-slate-900 dark:text-white truncate">
                          {conv.display_name}
                        </span>
                        <span className="text-[10px] text-slate-400 shrink-0">
                          {formatDate(conv.last_message_at)} {formatTime(conv.last_message_at)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {conv.last_direction === 'outbound' ? '↗ ' : ''}
                        {conv.last_message}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-2">
                        <span>{formatPhoneForDisplay(conv.phone_number)}</span>
                        {conv.city && <span>• {conv.city}</span>}
                      </div>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </div>

        {/* Active Chat Thread */}
        <div className="md:col-span-8 flex flex-col h-full min-h-0 bg-slate-50/50 dark:bg-[#0f111c]">
          {selectedPhone ? (
            <>
              {/* Chat Header */}
              <div className="px-4 py-3 bg-white dark:bg-[#141724] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <div>
                  <div className="font-bold text-sm text-slate-900 dark:text-white">
                    {activeConv?.display_name || formatPhoneForDisplay(selectedPhone)}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
                    <span>{formatPhoneForDisplay(selectedPhone)}</span>
                    {activeConv?.city && <span>• {activeConv.city}</span>}
                    {activeConv?.total_orders ? (
                      <span>• {activeConv.total_orders} {isRtl ? 'הזמנות' : 'orders'}</span>
                    ) : null}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => fetchMessages(false)}
                  className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition cursor-pointer"
                >
                  {isRtl ? 'רענן' : 'Refresh'}
                </button>
              </div>

              {/* Messages Feed */}
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {messages.length === 0 ? (
                  <div className="text-center text-xs text-slate-400 py-12">
                    {isRtl
                      ? 'אין הודעות בשיחה זו עדיין. שלח הודעה למטה כדי להתחיל.'
                      : 'No messages in this thread yet. Send a message below to start.'}
                  </div>
                ) : (
                  messages.map(m => {
                    const isOut = m.direction === 'outbound'
                    return (
                      <div key={m.id} className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                        <div
                          className={`max-w-[78%] rounded-2xl px-3.5 py-2 text-xs shadow-xs ${
                            isOut
                              ? 'bg-emerald-600 text-white rounded-br-sm'
                              : 'bg-white dark:bg-[#1a1f32] text-slate-900 dark:text-slate-100 border border-slate-200/70 dark:border-slate-700/70 rounded-bl-sm'
                          }`}
                        >
                          <p className="whitespace-pre-wrap break-words leading-relaxed">{m.message_body}</p>
                          <div
                            className={`text-[10px] mt-1 flex items-center justify-end gap-1.5 ${
                              isOut ? 'text-emerald-100' : 'text-slate-400'
                            }`}
                          >
                            <span>{formatTime(m.created_at)}</span>
                            {isOut && <span>✓</span>}
                          </div>
                        </div>
                      </div>
                    )
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Message Composer */}
              <form
                onSubmit={handleSend}
                className="p-3 bg-white dark:bg-[#141724] border-t border-slate-200 dark:border-slate-800 flex items-end gap-2"
              >
                <textarea
                  rows={2}
                  value={draftText}
                  onChange={e => setDraftText(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      handleSend()
                    }
                  }}
                  placeholder={isRtl ? 'הקלד הודעת WhatsApp... (Enter לשליחה)' : 'Type a WhatsApp message... (Enter to send)'}
                  className="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500/40 resize-none"
                />
                <button
                  type="submit"
                  disabled={sending || !draftText.trim()}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer shrink-0"
                >
                  {sending ? (isRtl ? 'שולח...' : 'Sending...') : (isRtl ? 'שלח' : 'Send')}
                </button>
              </form>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-400">
              {isRtl ? 'בחר שיחה מהרשימה או פתח שיחה חדשה' : 'Select a conversation or start a new chat'}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
