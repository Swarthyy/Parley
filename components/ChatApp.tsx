'use client'

import { useState, useRef, useEffect, useCallback, KeyboardEvent, FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  status?: string | null
  isStreaming?: boolean
}

const SUGGESTIONS = [
  "What's my current balance?",
  'How much did I spend this week?',
  'Break down my spending by category this month',
  'What were my biggest purchases last month?',
  'How does this month compare to last month?',
  'What did I spend on food this week?',
]

function genId() {
  return Math.random().toString(36).slice(2)
}

export default function ChatApp() {
  const [upToken, setUpToken] = useState<string>('')
  const [tokenInput, setTokenInput] = useState('')
  const [tokenError, setTokenError] = useState('')
  const [tokenVerifying, setTokenVerifying] = useState(false)
  const [showTokenModal, setShowTokenModal] = useState(false)

  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  // Load token from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem('up_token')
    if (saved) setUpToken(saved)
  }, [])

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  // Auto-resize textarea
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [input])

  const verifyAndSaveToken = async () => {
    const token = tokenInput.trim()
    if (!token) return

    setTokenVerifying(true)
    setTokenError('')

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'ping' }],
          upToken: token,
        }),
      })

      if (!res.ok) {
        const err = await res.json()
        throw new Error(err.error ?? 'Connection failed')
      }

      // Consume the stream briefly to check for errors
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let firstChunk = true
      let gotError = false

      while (firstChunk) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value)
        const lines = text.split('\n').filter((l) => l.startsWith('data:'))
        for (const line of lines) {
          const data = JSON.parse(line.slice(5))
          if (data.type === 'error') {
            gotError = true
            setTokenError(data.message)
          }
          firstChunk = false
          break
        }
      }
      reader.cancel()

      if (!gotError) {
        localStorage.setItem('up_token', token)
        setUpToken(token)
        setShowTokenModal(false)
        setTokenInput('')
      }
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : 'Failed to verify token')
    } finally {
      setTokenVerifying(false)
    }
  }

  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || isLoading) return

      const userMessage: Message = { id: genId(), role: 'user', content: text.trim() }
      const assistantId = genId()
      const assistantMessage: Message = {
        id: assistantId,
        role: 'assistant',
        content: '',
        status: 'Thinking...',
        isStreaming: true,
      }

      setMessages((prev) => [...prev, userMessage, assistantMessage])
      setInput('')
      setIsLoading(true)

      abortRef.current = new AbortController()

      try {
        const history = [
          ...messages,
          userMessage,
        ].map((m) => ({ role: m.role, content: m.content }))

        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: history, upToken }),
          signal: abortRef.current.signal,
        })

        if (!res.ok) {
          const err = await res.json()
          throw new Error(err.error ?? 'Request failed')
        }

        const reader = res.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const raw = line.slice(5).trim()
            if (!raw) continue

            const event = JSON.parse(raw)

            if (event.type === 'status') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, status: event.message } : m
                )
              )
            } else if (event.type === 'text') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, content: m.content + event.content, status: null }
                    : m
                )
              )
            } else if (event.type === 'done') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, isStreaming: false, status: null } : m
                )
              )
            } else if (event.type === 'error') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, content: `Error: ${event.message}`, isStreaming: false, status: null }
                    : m
                )
              )
            }
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') return
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: `Sorry, something went wrong: ${err instanceof Error ? err.message : String(err)}`,
                  isStreaming: false,
                  status: null,
                }
              : m
          )
        )
      } finally {
        setIsLoading(false)
      }
    },
    [messages, upToken, isLoading]
  )

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    sendMessage(input)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage(input)
    }
  }

  // ── Token setup screen ────────────────────────────────────────────────────
  if (!upToken && !showTokenModal) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center px-4">
        <div className="w-full max-w-md">
          <div className="flex items-center gap-3 mb-8">
            <div className="w-10 h-10 rounded-2xl bg-up-orange flex items-center justify-center text-xl">
              💬
            </div>
            <div>
              <h1 className="text-2xl font-bold text-white">Parley</h1>
              <p className="text-slate-400 text-sm">Your Up Banking assistant</p>
            </div>
          </div>

          <div className="bg-slate-900 rounded-2xl p-6 border border-slate-800">
            <h2 className="text-white font-semibold mb-1">Connect Up Banking</h2>
            <p className="text-slate-400 text-sm mb-4">
              Enter your Up Banking Personal Access Token to get started. Your token is stored
              locally on this device only.
            </p>

            <label className="block text-slate-300 text-sm font-medium mb-1">
              Personal Access Token
            </label>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && verifyAndSaveToken()}
              placeholder="up:yeah:..."
              className="w-full bg-slate-800 text-white rounded-xl px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-up-orange border border-slate-700 mb-3 placeholder-slate-500"
              autoComplete="off"
              autoFocus
            />

            {tokenError && (
              <p className="text-red-400 text-sm mb-3">⚠ {tokenError}</p>
            )}

            <button
              onClick={verifyAndSaveToken}
              disabled={!tokenInput.trim() || tokenVerifying}
              className="w-full bg-up-orange hover:bg-up-orange-dark disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold rounded-xl py-3 text-sm transition-colors"
            >
              {tokenVerifying ? 'Verifying...' : 'Connect'}
            </button>

            <p className="text-slate-500 text-xs mt-4 text-center">
              Get your token at{' '}
              <span className="text-slate-400">api.up.com.au</span>
            </p>
          </div>
        </div>
      </div>
    )
  }

  // ── Main chat UI ───────────────────────────────────────────────────────────
  return (
    <div className="flex flex-col h-screen bg-slate-950">
      {/* Header */}
      <header className="flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-900 shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-up-orange font-bold text-lg tracking-tight">Parley</span>
          <span className="text-slate-600 text-sm hidden sm:inline">× Up Banking</span>
        </div>
        <button
          onClick={() => setShowTokenModal(true)}
          className="text-slate-400 hover:text-white text-sm flex items-center gap-1.5 transition-colors"
          title="Change token"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          <span className="hidden sm:inline">Settings</span>
        </button>
      </header>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-6 pb-8">
            <div className="text-center">
              <div className="text-4xl mb-3">💰</div>
              <h2 className="text-white font-semibold text-xl mb-1">Hi, I&apos;m Parley</h2>
              <p className="text-slate-400 text-sm max-w-xs">
                Ask me anything about your Up Banking — balances, spending, trends, and more.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-lg">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => sendMessage(s)}
                  className="text-left text-sm text-slate-300 bg-slate-900 hover:bg-slate-800 border border-slate-700 hover:border-slate-600 rounded-xl px-4 py-3 transition-colors"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg) => (
              <MessageItem key={msg.id} message={msg} />
            ))}
            <div ref={messagesEndRef} />
          </>
        )}
      </div>

      {/* Input area */}
      <div className="shrink-0 border-t border-slate-800 bg-slate-900 px-4 py-3">
        <form onSubmit={handleSubmit} className="flex gap-2 max-w-3xl mx-auto items-end">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask about your finances…"
            rows={1}
            disabled={isLoading}
            className="flex-1 bg-slate-800 text-white placeholder-slate-500 rounded-2xl px-4 py-3 text-sm resize-none outline-none focus:ring-2 focus:ring-up-orange border border-slate-700 focus:border-transparent disabled:opacity-50 leading-relaxed"
            style={{ minHeight: '48px', maxHeight: '160px' }}
          />
          <button
            type="submit"
            disabled={!input.trim() || isLoading}
            className="bg-up-orange hover:bg-up-orange-dark disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-2xl px-4 h-12 shrink-0 transition-colors flex items-center justify-center"
          >
            {isLoading ? (
              <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            ) : (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
              </svg>
            )}
          </button>
        </form>
        <p className="text-slate-600 text-xs text-center mt-2">
          Enter to send · Shift+Enter for new line
        </p>
      </div>

      {/* Token modal */}
      {showTokenModal && (
        <div
          className="fixed inset-0 bg-black/70 flex items-end sm:items-center justify-center z-50 px-4 pb-4 sm:pb-0"
          onClick={(e) => e.target === e.currentTarget && setShowTokenModal(false)}
        >
          <div className="bg-slate-900 rounded-2xl p-6 border border-slate-700 w-full max-w-md">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-white font-semibold">Up Banking Token</h3>
              <button
                onClick={() => setShowTokenModal(false)}
                className="text-slate-400 hover:text-white transition-colors"
              >
                ✕
              </button>
            </div>

            <label className="block text-slate-300 text-sm font-medium mb-1">
              Personal Access Token
            </label>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && verifyAndSaveToken()}
              placeholder="up:yeah:..."
              className="w-full bg-slate-800 text-white rounded-xl px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-up-orange border border-slate-700 mb-3 placeholder-slate-500"
              autoFocus
            />

            {tokenError && <p className="text-red-400 text-sm mb-3">⚠ {tokenError}</p>}

            <div className="flex gap-2">
              <button
                onClick={() => {
                  localStorage.removeItem('up_token')
                  setUpToken('')
                  setShowTokenModal(false)
                  setMessages([])
                }}
                className="flex-1 bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium rounded-xl py-2.5 text-sm transition-colors"
              >
                Disconnect
              </button>
              <button
                onClick={verifyAndSaveToken}
                disabled={!tokenInput.trim() || tokenVerifying}
                className="flex-1 bg-up-orange hover:bg-up-orange-dark disabled:opacity-50 text-white font-semibold rounded-xl py-2.5 text-sm transition-colors"
              >
                {tokenVerifying ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── MessageItem ───────────────────────────────────────────────────────────────

function MessageItem({ message }: { message: Message }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] sm:max-w-xl bg-up-orange/20 border border-up-orange/30 rounded-2xl rounded-tr-sm px-4 py-3 text-white text-sm leading-relaxed whitespace-pre-wrap">
          {message.content}
        </div>
      </div>
    )
  }

  return (
    <div className="flex justify-start">
      <div className="max-w-[90%] sm:max-w-2xl">
        {message.status && (
          <div className="flex items-center gap-2 text-slate-400 text-xs mb-2 ml-1">
            <svg className="w-3 h-3 animate-spin shrink-0" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            {message.status}
          </div>
        )}
        {message.content && (
          <div className="bg-slate-800 border border-slate-700 rounded-2xl rounded-tl-sm px-4 py-3 text-slate-100 text-sm leading-relaxed">
            <div className="markdown">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
            </div>
            {message.isStreaming && message.content && (
              <span className="inline-block w-1.5 h-4 bg-slate-400 ml-0.5 animate-pulse align-text-bottom" />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
