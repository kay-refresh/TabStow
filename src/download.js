export async function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.downloads &&
      typeof chrome.downloads.download === 'function'
    ) {
      await new Promise((resolve, reject) => {
        try {
          chrome.downloads.download(
            { url, filename: fileName, saveAs: false, conflictAction: 'uniquify' },
            (downloadId) => {
              const err = chrome.runtime && chrome.runtime.lastError;
              if (err) reject(new Error(err.message || '下载失败'));
              else if (downloadId == null) reject(new Error('下载未启动'));
              else resolve(downloadId);
            },
          );
        } catch (e) {
          reject(e);
        }
      });
      return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
