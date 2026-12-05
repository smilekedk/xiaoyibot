// Exercise the same global entry point in web and desktop acceptance tests.
export async function connectSharedModel(
  page,
  { name, baseUrl, model, apiKey, returnTo = "小易" },
) {
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page
    .getByRole("button", { name: "新增 API 连接", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "新增 API 连接",
    exact: true,
  });
  await dialog.getByLabel("连接名称", { exact: true }).fill(name);
  await dialog.getByLabel("服务商", { exact: true }).selectOption("custom");
  await dialog.getByLabel("API 地址", { exact: true }).fill(baseUrl);
  await dialog.getByLabel("首个模型 ID", { exact: true }).fill(model);
  await dialog.getByLabel("API Key", { exact: true }).fill(apiKey);
  await dialog
    .getByRole("button", { name: "新增连接并接入模型", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .locator(".agent-model-settings")
    .screenshot({ path: "test-output/shared-model-library.png" });
  await page.locator(".bot-nav").filter({ hasText: returnTo }).first().click();
}
