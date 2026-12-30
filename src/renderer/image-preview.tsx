import { useEffect, useRef, useState } from 'react';
import { X } from './icons';

// 共用原生模态层，兼容独立窗口、弹窗内附件和动态插入的 Markdown 图片。
export function ImagePreview() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState<{ src: string; alt: string }>();
  const [actualSize, setActualSize] = useState(false);

  useEffect(() => {
    function open(event: MouseEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
      if (!(target instanceof HTMLImageElement) || !target.matches('.previewable-image[src]')) return;
      event.preventDefault();
      event.stopPropagation();
      target.focus({ preventScroll: true });
      setActualSize(false);
      setImage({ src: target.currentSrc || target.src, alt: target.alt || '图片' });
    }
    document.addEventListener('click', open, true);
    document.addEventListener('keydown', open, true);
    return () => {
      document.removeEventListener('click', open, true);
      document.removeEventListener('keydown', open, true);
    };
  }, []);

  useEffect(() => {
    if (image) dialog.current?.showModal();
  }, [image]);

  return <dialog ref={dialog} className="image-preview" aria-label="图片预览"
    onClose={() => setImage(undefined)}
    onKeyDown={e => e.stopPropagation()}
    onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
    {image && <>
      <div className="image-preview-actions">
        <button className="btn sm" type="button" onClick={() => setActualSize(!actualSize)}>{actualSize ? '适应窗口' : '原始大小'}</button>
        <button className="icon-btn" type="button" aria-label="关闭图片预览" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </div>
      <div className="image-preview-body" onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
        <img className={actualSize ? 'actual' : ''} src={image.src} alt={image.alt} onClick={() => setActualSize(!actualSize)} />
      </div>
    </>}
  </dialog>;
}
