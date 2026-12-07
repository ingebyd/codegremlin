// Strings of ROLE-204: a role from the user's words before the turn. The transcript line «Роль: X (по вашей просьбе)»
// and the card that asks before the turn when the role has more rights («Стать Кодером по вашей просьбе?» with the
// words of the message that asked). Spread into ru.ts and en.ts under a key of its own.

export const role204Ru = {
  roleWords: {
    label: "Смена роли по вашей просьбе",
    /** «стать <роль>»: the role in the instrumental case (`roleSwitch.as`); a role the app does not know gets `offerOther`. */
    offer: "Стать {{role}} по вашей просьбе?",
    offerOther: "Взять роль «{{role}}» по вашей просьбе?",
    reason: "Из сообщения: «{{words}}»",
    strip: "Роль: {{role}} (по вашей просьбе)",
  },
};

export const role204En: typeof role204Ru = {
  roleWords: {
    label: "Role change you asked for",
    offer: "Work as {{role}}, as your message asks?",
    offerOther: "Take the role «{{role}}», as your message asks?",
    reason: "From your message: «{{words}}»",
    strip: "Role: {{role}} (as you asked)",
  },
};
