/** Pilot: one hard-coded tracker. Changing searchUrl or maxPrice triggers a new baseline. */
export const PILOT_TRACKER = {
  key: "iphone15pro-pilot",
  name: "iPhone 15 Pro до 30 000 ₽ (пилот)",
  searchUrl:
    "https://www.avito.ru/all/telefony/mobilnye_telefony/apple/do-30tr-ASgBAgECAkS0wA3OqzmwwQ2I_DcBRcaaDBV7ImZyb20iOjAsInRvIjozMDAwMH0?context=H4sIAAAAAAAA_wEmANn_YToxOntzOjE6InkiO3M6MTY6IkZteHNlMElTVWY5VUpaZGgiO33dz5jkJgAAAA&f=ASgBAgECBESywA2Sn~0RtMANzqs5sMENiPw3jKcYmKLbFQFFxpoMFXsiZnJvbSI6MCwidG8iOjMwMDAwfQ&s=104",
  maxPrice: 30000,
} as const;

/** Android pilot (Chrome on the emulator): its own tracker, so its baseline never mixes with the desktop pilot. */
export const ANDROID_PILOT_TRACKER = {
  key: "iphone15pro-android-pilot",
  name: "iPhone 15 Pro до 30 000 ₽ (Android-пилот)",
  searchUrl:
    "https://www.avito.ru/all/telefony/mobilnye_telefony/apple/do-30tr-ASgBAgECAkS0wA3OqzmwwQ2I_DcBRcaaDBV7ImZyb20iOjAsInRvIjozMDAwMH0?context=H4sIAAAAAAAA_wE8AMP_YToyOntzOjg6ImZyb21QYWdlIjtzOjY6ImlubGluZSI7czoxNDoiaGFzRXh0cmFQYXJhbXMiO2I6MTt9bRCyeTwAAAA&f=ASgBAgECA0SywA2Sn~0RtMANzqs5sMENiPw3AUXGmgwVeyJmcm9tIjowLCJ0byI6MzAwMDB9&moreExpensive=0&presentationType=serp&radius=0&s=104",
  maxPrice: 30000,
} as const;
