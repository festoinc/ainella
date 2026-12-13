// Shared guidance text. Kept in its own module so expectations.ts and
// verification.ts can both use it without a circular import.
export const urlGuidance =
  "Assert authentication with an authenticated-only landmark, never with an absolute URL or origin. A cross-origin login or verification call is not a page navigation: the browser URL can stay on the login origin while the signed-in application loads elsewhere. Use a pathname check only for a route that actually changed in this document.";
