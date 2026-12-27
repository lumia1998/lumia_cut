import { useEffect } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '../../components/ui'
import { refresh, refreshImageCatalog, useAI } from './assistantState'

export function ImageConnection() {
  const status = useAI((s) => s.status)
  const refreshing = useAI((s) => s.refreshing)
  const gateway = status?.magpieImage ?? status?.magpie
  const gatewayOnline = Boolean(gateway?.ok)
  const imageCount = gateway?.imageModels?.length ?? 0
  const imageReady = gatewayOnline && imageCount > 0 && !gateway?.imageError
  const message = gatewayOnline
    ? gateway?.imageError || (!imageCount && '目录中没有绘图模型，请检查 Magpie 设置后刷新')
    : gateway?.message || '尚未连接 Magpie 绘图网关'

  useEffect(() => {
    const resume = () => refreshImageCatalog(5000)
    const reconnect = () => refreshImageCatalog(0)
    resume()
    window.addEventListener('focus', resume)
    window.addEventListener('online', reconnect)
    document.addEventListener('visibilitychange', resume)
    const timer = window.setInterval(() => refreshImageCatalog(message ? 15000 : 120000), 15000)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', reconnect)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [message])

  return (
    <div className="flex flex-col gap-1.5">
      <div className="magpie-status-row" role="status" aria-label="Magpie 网关与生图模型状态">
        <span className={'status-pill ' + (gatewayOnline ? 'ok' : 'err')}>
          <i className={'status-dot' + (gatewayOnline ? ' on' : '')} aria-hidden />
          网关：{gatewayOnline ? '在线' : '未连接'}
        </span>
        <span className={'status-pill ' + (imageReady ? 'ok' : gatewayOnline ? 'warn' : 'err')}>
          生图模型：{imageReady ? `可用 (${imageCount})` : gatewayOnline ? '未就绪' : '不可用'}
        </span>
      </div>
      <Button disabled={refreshing} aria-label="刷新绘图模型" onClick={() => void refresh()}>
        <RefreshCw size={14} className={refreshing ? 'animate-spin' : undefined} />
        {refreshing ? '正在连接 Magpie…' : '刷新绘图模型'}
      </Button>
      {!refreshing && message && (
        <p role="status" className="probe-status err">
          {message}
        </p>
      )}
    </div>
  )
}
