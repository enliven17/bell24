import { useEffect, useId, useRef, useState } from 'react'
import { BaseMark } from '../../components/Logo'
import { usd } from '../../market'
import { D, addressUrl, chain } from '../../chain/config'
import { tx } from '../../chain/tx'
import { shortAddr, useApp } from '../state'
import { IconChevron, CopyButton, IconExit, IconWallet, useToast } from '../ui'

/** 5×5 mirrored square identicon from the address: the halftone language at avatar size. */
export function Identicon({ address, size = 28 }: { address: string; size?: number }) {
  const hex = address.slice(2)
  const cells: Array<{ x: number; y: number; c: string }> = []
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++) {
      const v = parseInt(hex[(y * 3 + x) % hex.length], 16)
      if (v < 6) continue
      const c = v > 12 ? 'var(--orange)' : 'var(--paper)'
      cells.push({ x, y, c })
      if (x < 2) cells.push({ x: 4 - x, y, c })
    }
  return (
    <svg width={size} height={size} viewBox="0 0 7 7" className="ap-identicon" aria-hidden="true">
      <rect width="7" height="7" rx="1.4" fill="var(--blue)" />
      {cells.map((c, i) => (
        <rect key={i} x={c.x + 1} y={c.y + 1} width="1" height="1" fill={c.c} />
      ))}
    </svg>
  )
}

export function WalletMenu() {
  const { address, connecting, connect, disconnect, hasInjected, p, stocks, current, act, busy } = useApp()
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const id = useId()

  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      btn.current?.focus()
    }
    document.addEventListener('pointerdown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  if (!address)
    return (
      <div className="ap-wallet" ref={wrap}>
        <button
          ref={btn}
          type="button"
          className="ap-ui-btn ap-ui-btn-ink ap-wallet-btn"
          onClick={() => (hasInjected ? setOpen((o) => !o) : connect('base'))}
          disabled={connecting}
          aria-busy={connecting}
          aria-expanded={hasInjected ? open : undefined}
          aria-controls={hasInjected ? id : undefined}
        >
          {connecting ? <span className="ap-spinner" aria-hidden="true" /> : <IconWallet size={18} />}
          <span className="ap-wallet-label">{connecting ? 'Connecting' : 'Connect wallet'}</span>
        </button>
        {open && (
          <div className="ap-wallet-menu" id={id}>
            <div className="ap-wallet-actions ap-wallet-actions-col">
              <button type="button" className="ap-ui-btn ap-ui-btn-ink" onClick={() => (setOpen(false), connect('base'))}>
                <BaseMark size={16} /> Base Account
              </button>
              <button type="button" className="ap-ui-btn ap-ui-btn-line" onClick={() => (setOpen(false), connect('injected'))}>
                <IconWallet size={16} /> Browser wallet
              </button>
            </div>
          </div>
        )}
      </div>
    )

  const held = stocks.reduce((n, s) => n + s.held, 0)
  const u = p?.user

  return (
    <div className="ap-wallet" ref={wrap}>
      <button
        ref={btn}
        type="button"
        className="ap-ui-btn ap-ui-btn-paper ap-wallet-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <Identicon address={address} size={24} />
        <span className="ap-wallet-label mono">{shortAddr(address)}</span>
        <IconChevron size={16} className={open ? 'ap-flip' : undefined} />
      </button>
      {open && (
        <div className="ap-wallet-menu" id={id}>
          <div className="ap-wallet-head">
            <Identicon address={address} size={44} />
            <div>
              <b className="mono">{shortAddr(address)}</b>
              <span className="ap-wallet-net">
                <BaseMark size={14} /> {chain.name}
              </span>
            </div>
          </div>
          <dl className="ap-wallet-rows">
            <div>
              <dt>USDC</dt>
              <dd className="mono">{usd(u?.usdc ?? 0)}</dd>
            </div>
            <div>
              <dt>Stock tokens</dt>
              <dd className="mono">{usd(held)}</dd>
            </div>
            <div>
              <dt>Active cover</dt>
              <dd className="mono">{Object.keys(current).length} positions</dd>
            </div>
            <div>
              <dt>In the vault</dt>
              <dd className="mono">{usd(u?.deposit ?? 0)}</dd>
            </div>
          </dl>
          {D.testnet && (
            <button
              type="button"
              className="ap-ui-btn ap-ui-btn-orange ap-ui-btn-block"
              disabled={!!busy}
              onClick={() =>
                act({ pending: 'Minting', done: 'Test tokens added', body: '10,000 test USDC and about $5,000 of each stock token.' }, () =>
                  tx.faucet(stocks.map((s) => s.token)),
                )
              }
            >
              {busy === 'Minting' ? 'Minting test tokens' : 'Get test tokens'}
            </button>
          )}
          <div className="ap-wallet-actions">
            <CopyButton
              text={address}
              className="ap-ui-btn ap-ui-btn-line ap-ui-btn-sm"
              onCopied={(ok) => !ok && toast({ title: 'Could not copy', body: 'Your browser blocked clipboard access.', tone: 'orange' })}
            >
              Copy address
            </CopyButton>
            {addressUrl(address) && (
              <a className="ap-ui-btn ap-ui-btn-line ap-ui-btn-sm" href={addressUrl(address)} target="_blank" rel="noreferrer">
                Basescan
              </a>
            )}
            <button
              type="button"
              className="ap-ui-btn ap-ui-btn-line ap-ui-btn-sm"
              onClick={() => {
                setOpen(false)
                disconnect()
                toast({ title: 'Wallet disconnected' })
              }}
            >
              <IconExit size={16} /> Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
