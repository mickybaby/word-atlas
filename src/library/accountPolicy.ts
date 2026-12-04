import policy from "../../server/account-policy.json";

export const { username, password } = policy;
const namePattern = new RegExp(username.pattern);

export const usernameHelp = `${username.min}–${username.max} 个字符，以英文字母或数字开头，可含 . _ @ + -。`;
export const passwordHelp = `${password.min}–${password.max} 个字符。`;

export function validUsername(value: FormDataEntryValue | null) {
  if (typeof value !== "string") return false;
  const name = value.trim().toLowerCase();
  return name.length >= username.min && name.length <= username.max && namePattern.test(name);
}

export function validNewPassword(value: FormDataEntryValue | null) {
  return typeof value === "string" && value.length >= password.min && value.length <= password.max;
}
