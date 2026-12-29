import { MSG, TARGETS } from '../shared/constants.js';

const grantBtn = document.getElementById('grant-mic-btn');
const statusBox = document.getElementById('status-box');

function showStatus(tone, message) {
  statusBox.dataset.tone = tone;
  statusBox.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  statusBox.textContent = message;
  statusBox.hidden = false;
}

function formatMicError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '麥克風存取已被拒絕。請點擊瀏覽器網址列左側的權限圖示，將麥克風改為「允許」後再點一次按鈕。';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '找不到可用的麥克風裝置，請確認已接上麥克風後再試。';
  }
  if (name === 'NotReadableError') {
    return '麥克風正被其他應用程式佔用中，請先關閉佔用程式後再試。';
  }
  return err?.message
    ? `麥克風授權失敗：${err.message}`
    : '無法取得麥克風權限，請確認系統設定後再試。';
}

async function requestMicPermission() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showStatus('error', '此瀏覽器環境不支援麥克風存取。');
    return;
  }

  grantBtn.disabled = true;
  grantBtn.textContent = '正在請求授權…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }

    try {
      await chrome.runtime.sendMessage({
        target: TARGETS.BACKGROUND,
        type: MSG.MIC_PERMISSION_GRANTED,
      });
    } catch {
      // Side panel or background may reconnect on its own.
    }

    grantBtn.textContent = '已完成授權';
    showStatus('success', '麥克風授權成功！正在返回 YouTube KTV 包廂…');

    setTimeout(() => {
      window.close();
    }, 900);
  } catch (err) {
    grantBtn.disabled = false;
    grantBtn.textContent = '重新嘗試授權麥克風';
    showStatus('error', formatMicError(err));
  }
}

grantBtn.addEventListener('click', () => {
  void requestMicPermission();
});
