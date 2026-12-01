'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
async function main() {
  const f=JSON.parse(fs.readFileSync(0,'utf8'));
  const browser=await require(f.playwright).chromium.launch({executablePath:f.chrome,headless:true});
  try {
    for (const [width,token] of [[1440,f.reviewer],[390,f.operator]]) {
      const page=await browser.newPage({viewport:{width,height:900}});
      await page.goto(f.origin);
      await page.getByRole('link',{name:'模型灰度与接管'}).click();
      await page.getByLabel('环境凭据').fill(token);
      await page.getByRole('button',{name:'连接工作区'}).click();
      await page.getByRole('button',{name:new RegExp(f.id.slice(0,8))}).click();
      await page.getByText(/正确 17/).waitFor();
      if(width===1440){
        const review=page.locator('#requests details').filter({has:page.locator('summary',{hasText:'order-04'})});
        await review.locator('summary').click();
        await review.getByText(/原标注 refund · 当前 close/).waitFor();
        await review.getByLabel('label',{exact:true}).selectOption('close');
        await review.getByLabel('judgment').selectOption('confirmed');
        await review.getByLabel('复核证据').fill('Browser verified corrected reference.');
        await review.getByRole('button',{name:'保存复核'}).click();
        await page.getByText('已保存并回读。').waitFor();
        await review.locator('summary').click();
        await review.getByText(/v2 finance/).waitFor();
      } else {
        await page.locator('#handoffs').getByRole('button',{name:'接手'}).click();
        await page.getByText('已保存并回读。').waitFor();
        assert.equal(await page.locator('#handoffs article').filter({hasText:'接手 investigator'}).count(),2);
      }
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.close(); console.log('Browser verified',width);
    }
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
