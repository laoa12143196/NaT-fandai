import * as React from 'react'
import type { Branding } from './branding'

export function BrandLogo({ branding, size = 32, className = '' }: { branding: Branding; size?: number; className?: string }) {
  const [failed, setFailed] = React.useState<string | null>(null)
  const gradientId = `nat-logo-${React.useId().replace(/:/g, '')}`
  if (branding.logoUrl && branding.logoUrl !== failed) {
    return <img src={branding.logoUrl} alt='' aria-hidden='true' width={size} height={size}
      className={`block shrink-0 object-contain ${className}`} style={{ width: size, height: size }}
      onError={() => setFailed(branding.logoUrl)} />
  }
  return <svg width={size} height={size} viewBox='0 0 24 24' aria-hidden='true' className={`block shrink-0 ${className}`}>
    <defs>
      <linearGradient id={gradientId} x1='0' y1='0' x2='1' y2='1'>
        <stop offset='0' stopColor='#0c1424' />
        <stop offset='1' stopColor='#0c3440' />
      </linearGradient>
    </defs>
    <rect width='24' height='24' rx='5.4' fill={`url(#${gradientId})`} />
    <path d='M7.25 17.57V6.43' fill='none' stroke='#fff' strokeWidth='1.65' strokeLinecap='round' />
    <path d='M16.75 6.43v11.14' fill='none' stroke='#fff' strokeWidth='1.65' strokeLinecap='round' />
    <path d='M7.25 3.9 5.57 6.43h3.36Z' fill='#fff' />
    <path d='m16.75 20.1 1.68-2.53h-3.36Z' fill='#fff' />
    <path d='M7.25 7.34 16.75 16.66' fill='none' stroke='#ff7a29' strokeWidth='1.75' strokeLinecap='round' />
  </svg>
}
