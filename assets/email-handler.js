(() => {
  'use strict';

  const email = 'contact@quydang.name.vn';
  const gmailWebLink =
    'https://mail.google.com/mail/?view=cm&fs=1&to=' +
    encodeURIComponent(email);

  function openGmailWeb() {
    mdui.snackbar({
      message: 'Đang mở Gmail trên web...',
      position: 'top',
      timeout: 2500,
    });
    window.location.assign(gmailWebLink);
  }

  function openEmail() {
    const isAndroidChrome =
      /Android/i.test(navigator.userAgent) &&
      /\bChrome\/\d+/i.test(navigator.userAgent) &&
      !/\b(?:EdgA|OPR|SamsungBrowser)\//i.test(navigator.userAgent);

    if (isAndroidChrome) {
      const androidIntentLink =
        'intent:' +
        email +
        '#Intent;scheme=mailto;action=android.intent.action.SENDTO;' +
        'S.browser_fallback_url=' +
        encodeURIComponent(gmailWebLink) +
        ';end';

      mdui.snackbar({
        message: 'Đang mở ứng dụng Email...',
        position: 'top',
        timeout: 2500,
      });
      window.location.assign(androidIntentLink);
      return;
    }

    const mailtoLink = 'mailto:' + email;
    let handedOff = false;
    let fallbackTimer;

    const cleanup = () => {
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('blur', markHandedOff);
      window.removeEventListener('pagehide', markHandedOff);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
    const markHandedOff = () => {
      handedOff = true;
      cleanup();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) markHandedOff();
    };

    window.addEventListener('blur', markHandedOff, { once: true });
    window.addEventListener('pagehide', markHandedOff, { once: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    mdui.snackbar({
      message: 'Đang mở ứng dụng Email...',
      position: 'top',
      timeout: 6000,
      buttonText: 'MỞ GMAIL',
      onButtonClick: () => {
        cleanup();
        openGmailWeb();
      },
    });

    fallbackTimer = window.setTimeout(() => {
      cleanup();
      if (
        !handedOff &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      ) {
        openGmailWeb();
      }
    }, 2500);

    window.location.assign(mailtoLink);
  }

  window.openEmail = openEmail;
})();