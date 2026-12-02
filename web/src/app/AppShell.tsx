import './app.css'
import { useRef, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { WagmiProvider } from 'wagmi'
import { gsap, reducedMotion, useGSAP } from '../motion'
import { D, chain, wagmiConfig } from '../chain/config'
import { AppProvider, useApp } from './state'
import { ToastProvider } from './ui'
import { normalize } from './shell/nav'
import { Sidebar, TabBar } from './shell/Sidebar'
import { TopBar } from './shell/TopBar'
import { Agent, Cover, Home, Live, Receipt, Vault } from './screens'
import { ScreenSkeleton } from './screens/Skeletons'

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 2, refetchOnWindowFocus: true } } })

export default function AppShell({ path }: { path: string }) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AppProvider>
            <Shell path={path} />
          </AppProvider>
        </ToastProvider>
      </QueryClientProvider>
    </WagmiProvider>
  )
}

function Shell({ path }: { path: string }) {
  const main = useRef<HTMLElement>(null)
  const [pick, setPick] = useState(D.markets[0].symbol)
  const here = normalize(path)
  const { loading, error, p } = useApp()

  // Screen enter: each top-level block rises in, staggered. Synchronous, so StrictMode's
  // double-invoke is handled by useGSAP's own revert.
  useGSAP(
    () => {
      if (reducedMotion() || loading) return
      gsap.from('.ap-screen > *', { y: 22, autoAlpha: 0, duration: 0.7, ease: 'expo.out', stagger: 0.05, clearProps: 'transform,opacity,visibility' })
    },
    { scope: main, dependencies: [here, loading] },
  )

  const screen = (() => {
    switch (here) {
      case '/app/cover':
        return <Cover sym={pick} setSym={setPick} />
      case '/app/live':
        return <Live />
      case '/app/vault':
        return <Vault />
      case '/app/agent':
        return <Agent />
      case '/app/receipt':
        return <Receipt />
      default:
        return <Home onProtect={setPick} />
    }
  })()

  return (
    <div className="ap-app">
      <Sidebar path={here} />
      <div className="ap-app-main">
        <TopBar />
        <main className="ap-screen" key={here} ref={main} id="main">
          {error && !p ? (
            <div className="ap-banner" role="alert">
              <p>
                <b>Could not read the contracts on {chain.name}.</b> {error}
              </p>
            </div>
          ) : loading || !p ? (
            <ScreenSkeleton path={here} />
          ) : (
            screen
          )}
        </main>
        <footer className="ap-app-foot">
          <span>
            {D.testnet
              ? `${chain.name} testnet. Test USDC and test stock tokens, priced from the live Chainlink feeds on Base.`
              : `Live on ${chain.name}.`}
          </span>
          <span>Cover pays in USDC. Not available to US persons.</span>
        </footer>
      </div>
      <TabBar path={here} />
    </div>
  )
}
