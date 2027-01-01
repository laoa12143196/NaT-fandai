import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Alert, Button, Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter } from '@ui'
import { callJson } from './assistant-state'
import { downloadAsset, errorMessage, missingAssetReasonFor, shared, type UpdateInfo } from './update-shared'
import { connectionBridge } from './desktop-connection'
import { t } from '../i18n'

type PolicyResult = Pick<UpdateInfo, 'forceUpdate' | 'currentVersion' | 'repository'>
type Phase = 'idle' | 'downloading' | 'installing'

const POLL_MS = 500
const MAX_IDLE_POLLS = 20

function installerStatusText(info: UpdateInfo): string {
  switch (String(info.installerKind || '')) {
    case 'dmg': return t('安装包已下载完成，正在挂载磁盘映像…')
    case 'deb': return t('安装包已下载完成，正在打开系统安装器…')
    case 'appimage': return t('安装包已下载完成，正在启动新的 AppImage…')
    default: return t('安装包已下载完成，正在启动安装程序（需要管理员权限，会弹出 UAC 确认框）…')
  }
}

function launchedStatusText(info: UpdateInfo, restart: boolean): string {
  if (!restart) {
    return String(info.installerKind || '') === 'dmg'
      ? t('安装包已挂载，请在弹出的窗口里把应用拖进「应用程序」完成安装。安装完成后重新打开本程序即可。')
      : t('已打开系统安装器，请在它弹出的窗口里完成安装。安装完成后重新打开本程序即可。')
  }
  return t('安装程序已启动，本程序将退出以便完成覆盖安装。安装程序需要管理员权限，会弹出 UAC 确认框，请选择「是」。')
}

function RequiredUpdate() {
  const [policy, setPolicy] = useState<PolicyResult | null>(null)
  const [startupUpdate, setStartupUpdate] = useState<UpdateInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [percent, setPercent] = useState(0)
  const [status, setStatus] = useState('')
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    let disposed = false
    const loadPolicy = () => {
      void callJson<PolicyResult>('GET', '/api/update/policy')
        .then(result => { if (!disposed) setPolicy(result) })
        .catch(() => {})
    }
    const checkStartupUpdate = async () => {
      const bridge = shared().workbuddyDesktop
      const connection = connectionBridge()
      // 本机桌面端启动即检查：发现新版且拿到本机安装包时进入强制更新；
      // 网页端 / 远端沿用既有强制更新策略，不在这里自动拦截。
      if (!bridge || connection?.platform === 'web' || connection?.target) return
      try {
        const info = await bridge.checkUpdate()
        if (!disposed && info?.hasUpdate === true && downloadAsset(info)?.url) setStartupUpdate(info)
      } catch {
        /* 网络异常不阻塞启动，下次启动再检查 */
      }
    }
    const run = () => { loadPolicy(); void checkStartupUpdate() }
    const wbApp = (window as unknown as { wbApp?: { afterInitialLoad?: (task: () => void, maxDelayMs?: number) => void } }).wbApp
    let initialTimer: ReturnType<typeof setTimeout> | undefined
    if (wbApp?.afterInitialLoad) {
      wbApp.afterInitialLoad(() => { if (!disposed) run() }, 1000)
    } else {
      initialTimer = setTimeout(() => { if (!disposed) run() }, 800)
    }
    const timer = setInterval(loadPolicy, 60_000)
    return () => {
      disposed = true
      aliveRef.current = false
      if (initialTimer) clearTimeout(initialTimer)
      clearInterval(timer)
    }
  }, [])

  const required = policy?.forceUpdate?.required === true ? policy.forceUpdate : null
  const autoInfo = startupUpdate?.hasUpdate === true && downloadAsset(startupUpdate)?.url ? startupUpdate : null
  const active = Boolean(required || autoInfo)

  async function startDesktopUpdate(info: UpdateInfo): Promise<void> {
    const api = shared().workbuddyDesktop
    const asset = downloadAsset(info)
    if (!api || !asset?.url) throw new Error(missingAssetReasonFor(info) || t('未找到适用的更新包'))
    setPhase('downloading')
    setPercent(0)
    setStatus(t('正在下载…'))
    await api.downloadUpdate({ url: asset.url, name: asset.name })
    let idlePolls = 0
    while (aliveRef.current) {
      await new Promise(resolve => window.setTimeout(resolve, POLL_MS))
      const task = await api.updateProgress()
      if (!task) {
        idlePolls += 1
        if (idlePolls >= MAX_IDLE_POLLS) throw new Error(t('读取下载进度失败：{error}', { error: t('后端桥不可用') }))
        continue
      }
      idlePolls = 0
      if (task.error) throw new Error(t('下载失败：{error}', { error: task.error }))
      if (task.canceled) throw new Error(t('下载已取消，可重新点击「下载并更新」。'))
      if (task.active) {
        const value = Math.max(0, Math.min(100, Number(task.percent) || 0))
        setPercent(value)
        setStatus(t('正在下载…'))
        continue
      }
      if (task.done && task.path) {
        setPhase('installing')
        setStatus(installerStatusText(info))
        const result = await api.runInstaller(task.path, true, false)
        setStatus(launchedStatusText(info, result?.restart !== false))
        return
      }
    }
  }

  async function startUpdate(): Promise<void> {
    if (busy) return
    setBusy(true)
    setError('')
    let finished = false
    try {
      let info = autoInfo
      if (!info) {
        info = (await shared().workbuddyDesktop?.checkUpdate()) ?? null
        if (!info) throw new Error(t('无法读取更新信息'))
        if (info.hasUpdate === true && downloadAsset(info)?.url) setStartupUpdate(info)
      }
      if (info.hasUpdate === true && downloadAsset(info)?.url && !info.selfUpdate) {
        await startDesktopUpdate(info)
        finished = true
        return
      }
      // 网页端 / 容器 / 服务端形态沿用既有下载与安装流程。
      const forcedInfo: UpdateInfo = {
        ...info,
        forceUpdate: info.forceUpdate?.required
          ? info.forceUpdate
          : {
              required: true,
              minimumVersion: String(info.latestVersion || ''),
              targetVersion: String(info.latestVersion || ''),
              message: '',
            },
      }
      if (!window.wbUpdatePanel?.openAndDownload) throw new Error(t('软件版本检查设置不可用'))
      shared().wbApp?.showPage?.('settings')
      shared().wbSettingsPanel?.showCategory?.('about')
      await window.wbUpdatePanel.openAndDownload(forcedInfo)
      finished = true
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      if (!finished) {
        setBusy(false)
        setPhase('idle')
      }
    }
  }

  if (!active) return null
  const currentVersion = autoInfo?.currentVersion || policy?.currentVersion || ''
  const latestVersion = autoInfo?.latestVersion || required?.targetVersion || ''
  const message = required?.message?.trim()
    ? required.message
    : t('发现新版本 {latest}（当前 {current}）。{at}', { latest: latestVersion, current: currentVersion, at: '' })
  return <Dialog open onOpenChange={() => {}}>
    <DialogContent showCloseButton={false}>
      <DialogHeader><DialogTitle>{t('需要强制更新')}</DialogTitle></DialogHeader>
      <DialogBody>
        <Alert variant='warning'>{message}</Alert>
        {required ? <p>{t('当前版本 {current}，最低可用版本 {minimum}。', { current: currentVersion, minimum: required.minimumVersion })}</p> : null}
        <p className='text-xs text-muted-foreground'>{t('更新前无法继续调用模型；账号、配置和历史记录不会被删除。')}</p>
        {phase !== 'idle' ? (
          <div className='rounded-md border border-border bg-surface-2/60 px-3 py-2 text-sm'>
            <div>{phase === 'downloading' ? `${status}${percent ? ` ${percent}%` : ''}` : status}</div>
            {phase === 'downloading' ? (
              <div className='mt-2 h-1.5 overflow-hidden rounded-full bg-surface'>
                <div className='h-full rounded-full bg-primary transition-[width]' style={{ width: `${percent}%` }} />
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? <Alert variant='destructive'>{error}</Alert> : null}
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={() => { void startUpdate() }}>{busy ? t('正在更新…') : t('立即更新')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

let mounted = false
function mount() {
  if (mounted) return
  mounted = true
  const host = document.createElement('div')
  document.body.append(host)
  createRoot(host).render(<RequiredUpdate />)
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true })
else mount()
