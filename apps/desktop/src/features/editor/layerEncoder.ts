const canvas = new OffscreenCanvas(1, 1)
const context = canvas.getContext('bitmaprenderer')

self.onmessage = async ({ data }: MessageEvent<ImageBitmap>) => {
  try {
    if (!context) throw Error('无法初始化图层编码器')
    canvas.width = data.width
    canvas.height = data.height
    context.transferFromImageBitmap(data)
    postMessage(await canvas.convertToBlob({ type: 'image/png' }))
  } catch (error) {
    postMessage(error instanceof Error ? error.message : '图层编码失败')
  } finally {
    data.close()
  }
}

export {}
