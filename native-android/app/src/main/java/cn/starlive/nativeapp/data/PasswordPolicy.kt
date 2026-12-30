package cn.starlive.nativeapp.data

/** 与 packages/shared/src/password-policy.ts 保持同一口径。 */
const val PASSWORD_POLICY_MIN_LENGTH = 10
const val PASSWORD_POLICY_HINT = "至少 10 位，且同时包含大写字母、小写字母、数字和特殊符号"

fun passwordMeetsPolicy(password: String): Boolean {
    if (password.length < PASSWORD_POLICY_MIN_LENGTH) return false
    if (!Regex("[a-z]").containsMatchIn(password)) return false
    if (!Regex("[A-Z]").containsMatchIn(password)) return false
    if (!Regex("[0-9]").containsMatchIn(password)) return false
    return Regex("[^A-Za-z0-9\\s]").containsMatchIn(password)
}
