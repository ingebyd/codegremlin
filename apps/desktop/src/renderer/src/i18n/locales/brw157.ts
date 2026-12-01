// Strings of BRW-157: the agent's browser calls in the transcript (one quiet line per call; a click opens the «Браузер»
// tab) and what a permission card says about them. Spread into ru.ts and en.ts under keys of their own.

export const brw157Ru = {
  browserCall: {
    /** What the call did, before the page's host and title. */
    action: {
      navigate: "Открыл",
      read_page: "Прочитал страницу",
      get_text: "Прочитал текст",
      find: "Искал на странице",
      click: "Нажал",
      type: "Ввёл текст",
      key: "Нажал клавиши",
      scroll: "Прокрутил",
      screenshot: "Снимок страницы",
      console: "Консоль",
      network: "Сеть",
      tabs: "Вкладки браузера",
      other: "Браузер",
    },
    open: "Открыть вкладку «Браузер»",
  },
  permissionBrowser: {
    /** Under a card's row: why the call asks. */
    input: "Агент введёт текст на странице или нажмёт клавиши, которые могут отправить форму. Пароли и платёжные данные он не вводит никогда",
    askMode: "Режим Запрос: действия в браузере спрашивают",
    unresolved: "Не удалось узнать, куда ведёт {{host}}: адрес может оказаться на этом Mac или в вашей сети",
    page: "Страница: {{url}}",
  },
};

export const brw157En: typeof brw157Ru = {
  browserCall: {
    action: {
      navigate: "Opened",
      read_page: "Read the page",
      get_text: "Read the text",
      find: "Searched the page",
      click: "Clicked",
      type: "Typed",
      key: "Pressed keys",
      scroll: "Scrolled",
      screenshot: "Took a screenshot",
      console: "Console",
      network: "Network",
      tabs: "Browser tabs",
      other: "Browser",
    },
    open: "Open the «Browser» tab",
  },
  permissionBrowser: {
    input: "The agent will type on a page or press keys that may send a form. It never types passwords or payment data",
    askMode: "Ask mode: every browser action asks",
    unresolved: "Could not find out where {{host}} leads: it may be on this Mac or your network",
    page: "Page: {{url}}",
  },
};
