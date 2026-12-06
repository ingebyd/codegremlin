// Strings of CONN-169: oMLX as a known server. Spread into ru.ts and en.ts under a key of its own.

export const conn169Ru = {
  serverKey: {
    /** The model menu row of a found server that wants a key; a click opens the connection form. */
    row: "{{name}} найден, нужен ключ",
    /** Tooltip of that row. */
    title: "Открыть новое подключение с адресом сервера и ввести свой ключ",
  },
};

export const conn169En: typeof conn169Ru = {
  serverKey: {
    row: "{{name}} found, needs a key",
    title: "Open a new connection with the server's address and enter your key",
  },
};
