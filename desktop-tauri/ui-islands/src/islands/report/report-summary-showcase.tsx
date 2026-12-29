import * as React from 'react'
import { formatInt, type StatsGroup, type StatsSummary } from '../report-charts'
import { t } from '../../i18n'

type StatsBridge = {
  getStatsSummary?: (range: string) => Promise<StatsSummary | null | undefined>
}

/** 把数字文本拆成一格一格的键帽样式：数字进方块，千分位逗号独立显示。 */
function DigitTicker({ text }: { text: string }) {
  const nodes: React.ReactNode[] = []
  Array.from(text).forEach((ch, index) => {
    if (ch === ',') nodes.push(<span key={index} className='report-total-comma'>,</span>)
    else nodes.push(<span key={index} className='report-total-digit'>{ch}</span>)
  })
  return <div className='report-total-digits' aria-label={text}>{nodes}</div>
}

/**
 * 累计 Token 大数字卡。
 *
 * 独立拉一次「全部时间」的汇总，避免把当前档位的数字误标成累计；
 * 接口不可用或尚未返回时退回当前 summary 的读数。
 */
export function ReportTotalCard({ fallbackTokens }: { fallbackTokens: number | null | undefined }) {
  const [allTokens, setAllTokens] = React.useState<number | null>(null)

  React.useEffect(() => {
    let alive = true
    const api = (window as unknown as { workbuddyDesktop?: StatsBridge }).workbuddyDesktop
    if (!api?.getStatsSummary) return
    Promise.resolve(api.getStatsSummary('all')).then(result => {
      if (alive) setAllTokens(Number(result?.overview?.tokens) || 0)
    }).catch(() => { /* 累计读数只作装饰，失败时保留当前范围读数 */ })
    return () => { alive = false }
  }, [])

  const tokens = allTokens ?? (Number(fallbackTokens) || 0)
  return <section className='report-total-card' aria-label={t('累计消耗 Token')}>
    <div className='report-total-copy'>
      <h3>{t('累计消耗 Token')}</h3>
      <p>{t('全部时间 · 输入 + 输出')}</p>
    </div>
    <DigitTicker text={formatInt(tokens)} />
  </section>
}

/**
 * 与参考稿一致的 Token 排行表：排名 / 名称 / 总 Token。
 * 数据取当前档位下账号维度（无账号数据时退回模型维度）。
 */
export function ReportRankingCard({ title, rangeLabel, kindLabel, rows }: {
  title: string
  rangeLabel: string
  kindLabel: string
  rows: StatsGroup[] | null | undefined
}) {
  const items = React.useMemo(() => (Array.isArray(rows) ? rows : [])
    .map(item => ({
      id: String(item?.id ?? item?.model ?? ''),
      name: String(item?.label ?? item?.model ?? item?.id ?? '').trim() || t('未知'),
      tokens: Number(item?.totalTokens ?? item?.tokens) || 0,
    }))
    .filter(item => item.tokens > 0)
    .sort((left, right) => right.tokens - left.tokens)
    .slice(0, 8), [rows])

  if (!items.length) return null
  return <section className='report-ranking-card' aria-label={title}>
    <div className='report-ranking-head'>
      <h3>{title}</h3>
      <span>{rangeLabel}</span>
    </div>
    <table className='report-ranking-table'>
      <thead>
        <tr>
          <th>{t('排名')}</th>
          <th>{kindLabel}</th>
          <th>{t('总 Token')}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((item, index) => <tr className='report-ranking-row' key={`${item.id}-${index}`}>
          <td><span className='report-ranking-index'>{index + 1}</span></td>
          <td><span className='report-ranking-name' title={item.name}>{item.name}</span></td>
          <td><span className='report-ranking-total'>{formatInt(item.tokens)}</span></td>
        </tr>)}
      </tbody>
    </table>
  </section>
}
