// An unavailable options endpoint does not mean that password sign-in is disabled.
export function adminLoginState(options: { password?: boolean; feishu?: boolean } | null, error: string | null) {
  const feishu = options?.feishu === true;
  const password = options?.password !== false;
  const unavailable = typeof options?.password !== "boolean" || typeof options?.feishu !== "boolean";
  let message: string | null = null;

  if (!password) {
    message = feishu ? "本站未启用密码登录，请使用飞书登录。" : "本站未启用密码登录，请联系网站负责人。";
  } else if (error === "too-many") {
    message = "密码登录尝试次数过多，请暂停尝试，稍后再登录。";
  } else if (error === "unset") {
    message = "上次尝试时密码登录尚未启用，请向网站负责人确认。";
  } else if (error === "wrong") {
    message = "登录未完成。可能是密码不符或服务暂时不可用，请勿连续提交。需要重新登录时再核对本站的管理员密码。";
  } else if (error) {
    message = "登录未成功，请联系网站负责人。";
  } else if (unavailable) {
    message = "暂时无法确认可用的登录方式，请稍后刷新页面。";
  }

  return { password, feishu, message };
}
