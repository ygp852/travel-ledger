import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const VISUAL_DIR = path.resolve(process.cwd(), 'output/tests/visual');
fs.mkdirSync(VISUAL_DIR, { recursive: true });

test.describe('Travel Ledger L1 + L2 Real Browser E2E & Visual Evidence', () => {
  test('SMOKE-01, FLOW-01..07, DESIGN-01..02 full end-to-end journey', async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        // Exclude only the two browser-level resource logs caused by our intentional 503 no-key and setOffline(true) tests
        if (
          txt.includes('status of 503 (Service Unavailable)') ||
          txt.includes('net::ERR_INTERNET_DISCONNECTED')
        ) {
          return;
        }
        consoleErrors.push(txt);
      }
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500 && !res.url().includes('/parse')) {
        serverErrors.push(`${res.status()} ${res.url()}`);
      }
    });

    // ==================== SMOKE-01 & P01 建房首页 ====================
    await page.goto(baseURL!);
    await expect(page.getByRole('heading', { name: '老杨旅行记账' })).toBeVisible();
    await page.getByRole('button', { name: '填入示例' }).click();
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l2-create.png') });

    await page.getByRole('button', { name: '创建并进入旅行账本' }).click();
    await page.waitForURL(/\/r\/.+/);
    const roomUrl = page.url();
    const roomToken = roomUrl.split('/r/')[1];
    expect(roomToken.length).toBeGreaterThanOrEqual(20);
    await expect(page.getByRole('heading', { name: '东京红叶四人行' })).toBeVisible();

    // ==================== FLOW-01: 另一位朋友无痕进房（4位口令 + 整卡认领身份 + 刷新持久 + 切身份） ====================
    const friendCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const friendPage = await friendCtx.newPage();
    await friendPage.goto(roomUrl);
    await expect(friendPage.getByRole('heading', { name: '输入 4 位房间口令' })).toBeVisible();
    await friendPage.screenshot({ path: path.join(VISUAL_DIR, 'l2-pin.png') });

    await friendPage.getByLabel('4位房间口令').fill('2026');
    await friendPage.getByRole('button', { name: '验证并进房' }).click();
    await expect(friendPage.getByText('点选你的身份，即刻一起联机记账')).toBeVisible();
    await friendPage.screenshot({ path: path.join(VISUAL_DIR, 'l2-claim.png') });

    await friendPage.getByRole('button', { name: /王明/ }).click();
    await expect(friendPage.getByText('当前身份：王明（我）')).toBeVisible();

    // Refresh preserves identity
    await friendPage.reload();
    await expect(friendPage.getByText('当前身份：王明（我）')).toBeVisible();

    // Switch identity to 林屿
    await friendPage.getByText('当前身份：王明（我）').click();
    await friendPage.getByRole('dialog', { name: '切换当前身份' }).getByRole('button', { name: /林屿/ }).click();
    await expect(friendPage.getByText('当前身份：林屿（我）')).toBeVisible();
    await friendCtx.close();

    // ==================== FLOW-02: 记账闭环（含语音降级保留原文 + 拦截模拟确认卡 + 5笔混合账单 + 手改单笔汇率） ====================
    // 1. Test no-key /parse graceful degradation keeps text intact + one-tap manual fallback
    const voiceInput = page.getByLabel('语音或一句话记账输入框');
    await voiceInput.fill('买水 260 日元小李付大家平分');
    await page.getByLabel('智能解析').click();
    await expect(page.getByRole('button', { name: '一键转手动记账' })).toBeVisible();
    await expect(voiceInput).toHaveValue('买水 260 日元小李付大家平分');

    // 2. Intercept /parse once to verify full 3-second Confirmation Card UX (mixed dinner 8600 JPY, 老王 +1200 JPY wine)
    const membersResp = await page.request.get(`${baseURL}/api/rooms/${roomToken}/meta`);
    const metaJson = (await membersResp.json()) as {
      room: { members: Array<{ id: string; name: string }> };
    };
    const [m1, m2, m3, m4] = metaJson.room.members;

    await page.route(`**/api/rooms/${roomToken}/parse`, async (route) => {
      const reqBody = route.request().postDataJSON() as { text: string };
      if (reqBody.text.includes('还账')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            draft: {
              intent: 'settlement',
              rawText: reqBody.text,
              fromMemberId: m3.id,
              toMemberId: m1.id,
              baseAmountMinor: 30000,
              note: '微信转账还账',
              needsReviewFields: [],
            },
          }),
        });
        return;
      }
      const isInitialWrongAmount = reqBody.text.includes('9000');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          draft: {
            intent: 'expense',
            rawText: reqBody.text,
            title: '新宿居酒屋晚餐',
            occurredOn: '2026-12-24',
            category: '餐饮',
            splitMode: 'mixed',
            payerId: m1.id,
            origCurrency: 'JPY',
            origAmountMinor: isInitialWrongAmount ? 9000 : 8600,
            fxRate: 0.048,
            fxSource: 'fallback',
            fxIsFallbackOrStale: true,
            sharedMemberIds: [m1.id, m2.id, m3.id, m4.id],
            extraItems: [{ memberId: m2.id, origAmountMinor: 1200, note: '酒' }],
            exactSplits: [],
            beneficiaryId: null,
            note: '',
            needsReviewFields: ['fxRate'],
          },
        }),
      });
    });

    // Verify re-parse inside ConfirmSheet updates form values cleanly (regression for P1 bug #1)
    await voiceInput.fill('晚饭我刷了 9000 日元，老王多喝了一杯 1200 日元的酒，剩下的我们四个平分');
    await page.getByLabel('智能解析').click();
    const confirmDialog = page.getByRole('dialog', { name: '核对后确认入账' });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.getByRole('button', { name: /确认入账 ¥432\.00/ })).toBeVisible();
    await confirmDialog
      .locator('textarea')
      .fill('晚饭我刷了 8600 日元，老王多喝了一杯 1200 日元的酒，剩下的我们四个平分');
    await confirmDialog.getByRole('button', { name: '重新解析' }).click();
    await expect(confirmDialog.getByText('参考汇率')).toBeVisible();
    await expect(confirmDialog.getByText('¥146.40')).toBeVisible();
    await expect(confirmDialog.getByRole('button', { name: /确认入账 ¥412\.80/ })).toBeVisible();
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l1-confirm.png') });

    await confirmDialog.getByRole('button', { name: /确认入账 ¥412\.80/ }).click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.getByText('新宿居酒屋晚餐')).toBeVisible();

    // 3. Add remaining 4 real expenses via API + Manual UI (water 260 JPY, vinyl personal_self 4500 JPY, hotel 3200 CNY, N'EX 12280 JPY with manual rate override)
    // Add mineral water via Manual Sheet UI
    await page.getByRole('button', { name: '手记', exact: true }).click();
    const manualDialog = page.getByRole('dialog', { name: '手动记一笔' });
    await expect(manualDialog).toBeVisible();
    await manualDialog.getByPlaceholder('如：全家矿泉水两瓶').fill('全家矿泉水两瓶');
    await manualDialog.getByPlaceholder('0').fill('260');
    await manualDialog.getByLabel('当笔锁定汇率').fill('0.048077');
    await manualDialog.locator('select').nth(1).selectOption(m3.id);
    await manualDialog.locator('select').nth(2).selectOption('零食日用');
    await manualDialog.getByRole('button', { name: /保存入账/ }).click();
    await expect(manualDialog).toBeHidden();

    // Add 3 more real expenses via authenticated API
    const extraExpenses = [
      {
        clientRequestId: 'e2e-vinyl',
        title: '涩谷黑胶唱片',
        occurredOn: '2026-12-24',
        category: '购物',
        splitMode: 'personal_self',
        payerId: m1.id,
        origCurrency: 'JPY',
        origAmountMinor: 4500,
        fxRate: 0.048,
        fxSource: 'live',
        actorName: '林屿',
      },
      {
        clientRequestId: 'e2e-hotel',
        title: '新宿温泉酒店两晚',
        occurredOn: '2026-12-23',
        category: '住宿',
        splitMode: 'equal_all',
        payerId: m1.id,
        origCurrency: 'CNY',
        origAmountMinor: 320000,
        fxRate: 1,
        fxSource: 'same',
        actorName: '林屿',
      },
      {
        clientRequestId: 'e2e-nex',
        title: "成田特快 N'EX 车票",
        occurredOn: '2026-12-23',
        category: '交通',
        splitMode: 'equal_all',
        payerId: m2.id,
        origCurrency: 'JPY',
        origAmountMinor: 12280,
        fxRate: 0.048,
        fxSource: 'manual',
        actorName: '王明',
      },
    ];
    for (const payload of extraExpenses) {
      const r = await page.request.post(`${baseURL}/api/rooms/${roomToken}/expenses`, {
        data: payload,
      });
      expect(r.status()).toBe(201);
    }

    await page.reload();
    await expect(page.getByText('新宿温泉酒店两晚')).toBeVisible();
    await expect(page.getByText('全部 5 笔')).toBeVisible();
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l1-ledger.png') });

    // ==================== FLOW-03: 筛选、编辑与二次确认删除 ====================
    await page.getByRole('button', { name: '餐饮', exact: true }).click();
    await expect(page.getByText('新宿居酒屋晚餐')).toBeVisible();
    await expect(page.getByText('新宿温泉酒店两晚')).toBeHidden();
    await page.getByRole('button', { name: '全部 5 笔' }).click();

    // Add temp expense then test cancel delete + confirm delete
    await page.request.post(`${baseURL}/api/rooms/${roomToken}/expenses`, {
      data: {
        clientRequestId: 'e2e-temp-del',
        title: '临时测试误记',
        occurredOn: '2026-12-24',
        category: '其他',
        splitMode: 'equal_all',
        payerId: m1.id,
        origCurrency: 'CNY',
        origAmountMinor: 5000,
        fxRate: 1,
        fxSource: 'same',
        actorName: '林屿',
      },
    });
    await page.reload();
    await page.getByText('临时测试误记').click();
    const editDialog = page.getByRole('dialog', { name: '编辑账单' });
    await expect(editDialog).toBeVisible();
    await editDialog.getByRole('button', { name: '删除这笔账单' }).click();
    await expect(editDialog.getByText(/确认删除「临时测试误记」/)).toBeVisible();
    await editDialog.getByRole('button', { name: '取消' }).click();
    await expect(editDialog.getByRole('button', { name: '删除这笔账单' })).toBeVisible();
    await editDialog.getByRole('button', { name: '删除这笔账单' }).click();
    await editDialog.getByRole('button', { name: '确认删除' }).click();
    await expect(editDialog).toBeHidden();
    await expect(page.getByText('临时测试误记')).toBeHidden();

    // ==================== FLOW-04: 双视角消费分析图 ====================
    await page.getByRole('button', { name: '分析' }).click();
    await expect(page.getByTestId('analytics-total')).toHaveText('¥1,255.28');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l1-analytics.png') });

    await page.getByRole('button', { name: '全队共同花销' }).click();
    await expect(page.getByTestId('analytics-total')).toHaveText('¥4,214.74');
    await page.getByLabel('含个人独享消费').check();
    await expect(page.getByTestId('analytics-total')).toHaveText('¥4,430.74');

    // ==================== FLOW-05: 登机牌式抵扣清账单 + 复制发群 + 标记结清 + 还款隔离 ====================
    await page.getByRole('button', { name: '结算' }).click();
    await expect(page.getByText('AA 抵扣清账单')).toBeVisible();
    await expect(page.getByTestId('transfer-count')).toHaveText('3 笔');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l1-settle.png') });

    await page.getByRole('button', { name: '复制清账单发微信群' }).click();
    await expect(page.getByText('已复制纯文本清账单，可直接粘贴微信群')).toBeVisible();

    // Mark first transfer settled
    await page.getByRole('button', { name: '标记已结清' }).first().click();
    await expect(page.getByTestId('transfer-count')).toHaveText('2 笔');
    await expect(page.getByText('已结清还款记录')).toBeVisible();

    // Verify F05 analytics total is 100% untouched by settlement!
    await page.getByRole('button', { name: '分析' }).click();
    await expect(page.getByTestId('analytics-total')).toHaveText('¥1,255.28');

    // Undo the settlement with 2-step confirmation
    await page.getByRole('button', { name: '结算' }).click();
    await page.getByRole('button', { name: '撤销' }).first().click();
    await page.getByRole('button', { name: '确认撤销' }).click();
    await expect(page.getByTestId('transfer-count')).toHaveText('3 笔');

    // ==================== FLOW-06: 行程设置（新增成员、自定义汇率不追溯历史） ====================
    await page.getByRole('button', { name: '账本', exact: true }).click();
    await page.getByLabel('行程设置').click();
    const settingsDialog = page.getByRole('dialog', { name: '行程设置' });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('button', { name: '添加成员' }).click();
    await settingsDialog.getByPlaceholder('姓名').last().fill('张伟');
    await settingsDialog.getByPlaceholder('外号（逗号分隔）').last().fill('大伟');
    await settingsDialog.getByLabel('自定义 JPY 汇率').fill('0.05');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l2-settings.png') });
    await settingsDialog.getByRole('button', { name: '保存行程设置' }).click();
    await expect(settingsDialog).toBeHidden();

    // Verify new JPY expense uses 0.05 while historical 8600 JPY stays ¥412.80
    await page.getByRole('button', { name: '手记', exact: true }).click();
    const m2Dialog = page.getByRole('dialog', { name: '手动记一笔' });
    await expect(m2Dialog.getByLabel('当笔锁定汇率')).toHaveValue('0.05');
    await m2Dialog.getByPlaceholder('如：全家矿泉水两瓶').fill('新汇率拉面');
    await m2Dialog.getByPlaceholder('0').fill('1000');
    await m2Dialog.getByRole('button', { name: /保存入账 ¥50\.00/ }).click();
    await expect(page.getByText('新汇率拉面')).toBeVisible();
    await expect(page.getByText('¥412.80')).toBeVisible();

    // ==================== FLOW-07: 口述还款确认卡 + 断网弱网草稿箱一键重发 ====================
    await voiceInput.fill('我刚微信转给林屿 300 块还账了');
    await page.getByLabel('智能解析').click();
    const repayDialog = page.getByRole('dialog', { name: '确认记为还款' });
    await expect(repayDialog).toBeVisible();
    await repayDialog.getByRole('button', { name: '确认记为还款' }).click();
    await expect(repayDialog).toBeHidden();

    // Simulate offline manual submit -> saved to local offline draft box -> online resend
    await context.setOffline(true);
    await page.getByRole('button', { name: '手记', exact: true }).click();
    const offDialog = page.getByRole('dialog', { name: '手动记一笔' });
    await offDialog.getByPlaceholder('如：全家矿泉水两瓶').fill('地下餐厅抹茶冰');
    await offDialog.getByPlaceholder('0').fill('600');
    await offDialog.getByRole('button', { name: /保存入账/ }).click();
    await expect(page.getByText(/本机草稿箱有 1 条待发记录/)).toBeVisible();
    await expect(page.getByText(/地下餐厅抹茶冰/)).toBeVisible();

    await context.setOffline(false);
    await page.getByRole('button', { name: '一键重发' }).click();
    await expect(page.getByText(/本机草稿箱/)).toBeHidden();
    await expect(page.getByText('地下餐厅抹茶冰')).toBeVisible();

    // ==================== DESIGN-02: 20+ 条真实中文多币种数据整屏扫查 ====================
    const realItems = [
      ['筑地市场海鲜丼', '餐饮', 'JPY', 6800],
      ['浅草寺人力车', '玩乐', 'JPY', 9000],
      ['银座手冲咖啡', '餐饮', 'JPY', 2400],
      ['地铁一日券四张', '交通', 'JPY', 3200],
      ['便利店饭团早餐', '零食日用', 'JPY', 1180],
      ['晴空塔观景台门票', '玩乐', 'JPY', 8400],
      ['上野药妆公用防晒', '零食日用', 'JPY', 1950],
      ['原宿可丽饼', '餐饮', 'JPY', 2100],
      ['表参道打车回酒店', '交通', 'JPY', 3600],
      ['秋叶原伴手礼盒', '购物', 'JPY', 5400],
      ['箱根浪漫特快补票', '交通', 'JPY', 4600],
      ['芦之湖游船票', '玩乐', 'JPY', 4800],
      ['温泉鸡蛋与牛奶', '零食日用', 'JPY', 1200],
      ['怀石料理加菜', '餐饮', 'JPY', 14200],
      ['机场免税店烟酒', '购物', 'USD', 8500],
    ] as const;

    for (let i = 0; i < realItems.length; i++) {
      const [t, cat, curr, amt] = realItems[i];
      await page.request.post(`${baseURL}/api/rooms/${roomToken}/expenses`, {
        data: {
          clientRequestId: `bulk-${i}`,
          title: t,
          occurredOn: i % 2 === 0 ? '2026-12-24' : '2026-12-23',
          category: cat,
          splitMode: 'equal_all',
          payerId: i % 2 === 0 ? m1.id : m2.id,
          origCurrency: curr,
          origAmountMinor: amt,
          fxRate: curr === 'JPY' ? 0.05 : 7.25,
          fxSource: 'live',
          actorName: i % 2 === 0 ? '林屿' : '王明',
        },
      });
    }

    await page.reload();
    await expect(page.getByText('全部 22 笔')).toBeVisible();
    await page.screenshot({ path: path.join(VISUAL_DIR, 'l2-bulk-22.png') });

    // Assert zero console errors, zero 5xx errors, and zero horizontal overflow
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);

    // Verify back to Home shows ONLY this device's room, and Admin button opens cleanly
    await page.getByLabel('返回首页切换账本').click();
    await expect(page.getByRole('heading', { name: '老杨旅行记账' })).toBeVisible();
    await expect(page.getByText('东京红叶四人行')).toBeVisible();
    await page.getByLabel('房主管理与云端找回').click();
    await expect(page.getByRole('dialog', { name: '房主管理' })).toBeVisible();
    await page.getByLabel('关闭房主管理').click();

    expect(consoleErrors).toEqual([]);
    expect(serverErrors).toEqual([]);

    await context.close();
  });
});
