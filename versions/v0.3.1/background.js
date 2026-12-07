chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "ETS_TOGGLE_PANEL" });
  } catch (err) {
    // Если вкладка была открыта до установки расширения, можно подгрузить скрипт на лету
    console.warn("ETS extension: unable to reach tab, reload the ETS page once.", err);
  }
});
