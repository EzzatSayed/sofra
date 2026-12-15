/* Sofra live check suite.
   Usage in a live page (any origin of the app):
     await loadScript('/checks/twelve.js'); await window.runTwelve();
   runTwelve() runs ONE phase and returns {done:false,nextUrl} when it needs a
   navigation, or {done:true,result} with the whole JSON at the end.
   Progress and collected evidence live in sessionStorage under "t12". */
(function(){
  const KEY='t12';
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const S={get(){try{return JSON.parse(sessionStorage.getItem(KEY)||'{"phase":0,"out":{}}')}catch(e){return {phase:0,out:{}}}},
           set(v){sessionStorage.setItem(KEY,JSON.stringify(v))}};
  const api=async(path,opt)=>{const r=await fetch(path,opt); let j=null; try{j=await r.json()}catch(e){} return {status:r.status,body:j}};
  const txt=el=>el?el.innerText.replace(/\s+/g,' ').trim():'';
  const click=sel=>{const el=document.querySelector(sel); if(el){el.click(); return true} return false};
  const setVal=(id,v)=>{const el=document.getElementById(id); if(!el)return false; el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); return true};

  window.runTwelve=async function(){
    const st=S.get(); st.out=st.out||{};
    const rec=(k,v)=>{st.out[k]=v};
    /* ---------- phase 0: document diagnostics ---------- */
    if(st.phase===0){
      rec('ranOn', location.href);
      rec('outerHTMLLength', document.documentElement.outerHTML.length);
      rec('scripts', [...document.querySelectorAll('script')].map(s=>({src:s.src||null, inlineLength:s.src?0:s.textContent.length})));
      rec('constSeedsCount', (document.documentElement.outerHTML.match(/const SEEDS/g)||[]).length);
      rec('bodyCount', document.getElementsByTagName('body').length);
      st.phase=1; S.set(st);
      return {done:false, nextUrl: location.origin + '/sofra/?r=abou-khalil&t12=1'};
    }
    /* ---------- phase 1: public Arabic page ---------- */
    if(st.phase===1){
      const skip=[...document.querySelectorAll('[data-act]')].find(b=>/See the menu|بس بدي شوف/.test(b.textContent)); if(skip) skip.click();
      await wait(600);
      const t=document.body.innerText;
      rec('item2_arabicCard', {pass: !/Taboulé/.test(t) && /Tabbouleh/.test(t), hasFrenchName:/Taboulé/.test(t), hasEnglishName:/Tabbouleh/.test(t), sample:[...document.querySelectorAll('.dish-fr')].slice(0,3).map(e=>e.innerText.trim())});
      const cb=document.querySelector('.cartbar');
      rec('item11_cartBar', {pass: !!cb && getComputedStyle(cb).display==='none', display: cb?getComputedStyle(cb).display:'absent', cartCount: (document.querySelector('.cart-count')||{}).textContent||null});
      const fab=document.querySelector('.fab');
      const fabBox=fab?fab.getBoundingClientRect():null;
      const under=fabBox?document.elementFromPoint(fabBox.left+fabBox.width/2, fabBox.top+fabBox.height/2):null;
      rec('item6_chatButton', {pass: !fab || getComputedStyle(fab).display==='none', fabDisplay: fab?getComputedStyle(fab).display:'absent', elementAtItsCentre: under?under.tagName+'.'+String(under.className).slice(0,30):null});
      st.phase=2; S.set(st);
      return {done:false, nextUrl: location.origin + '/sofra/?r=abou-khalil&v=admin&t12=1'};
    }
    /* ---------- phase 2: owner, dish save + sign out ---------- */
    if(st.phase===2){
      const gate=document.querySelector('input[inputmode=one-time-code]');
      if(gate){
        gate.value='4821'; gate.dispatchEvent(new Event('input',{bubbles:true}));
        const b=[...document.querySelectorAll('button')].find(x=>/دخول|Sign in/.test(x.textContent)); if(b)b.click();
        await wait(2200);
      }
      const calls=[]; const of=window.fetch;
      window.fetch=function(...a){ try{calls.push({url:String(a[0]), method:(a[1]&&a[1].method)||'GET'})}catch(e){} return of.apply(this,a) };
      click('[data-act="tab"][data-val="menu"]'); await wait(900);
      const before=document.querySelectorAll('.ed-row').length;
      click('[data-act="newitem"]'); await wait(700);
      setVal('fAr','فحص آلي'); setVal('fFr','Automated check'); setVal('fDar','وصف'); setVal('fDfr','desc'); setVal('fPrice','4.25');
      click('[data-act="saveitem"]'); await wait(2500);
      const after=document.querySelectorAll('.ed-row').length;
      const sheet=document.querySelector('#sheet');
      const m=await api('/sofra/api/menu?rest=abou-khalil');
      const items=(m.body&&(m.body.menu||m.body).items)||[];
      const saved=items.filter(i=>i.ar==='فحص آلي');
      rec('item1_dishSave', {pass: calls.some(c=>/\/api\/menu/.test(c.url)&&c.method==='PUT') && after>before && saved.length===1,
        fetchCalls:calls, itemCountBefore:before, itemCountAfter:after, sheetOpenAfterSave: !!(sheet&&sheet.innerHTML),
        apiReadBack: saved, apiStatus:m.status});
      /* clean up the check dish (always, even if the save failed) */
      if(saved.length===1){
        const ss=JSON.parse(localStorage.getItem('sofra:session')||'{}');
        const menu=m.body.menu||m.body;
        menu.items=menu.items.filter(i=>i.ar!=='فحص آلي');
        await api('/sofra/api/menu',{method:'PUT',headers:{'content-type':'application/json',authorization:'Bearer '+(ss.v||'')},body:JSON.stringify({menu:menu})});
      }
      const beforeKeys=Object.keys(localStorage).map(k=>({k, v:localStorage.getItem(k)}));
      const lo=[...document.querySelectorAll('[data-act="logout"]')][0]; if(lo)lo.click();
      await wait(1200);
      const afterKeys=Object.keys(localStorage).map(k=>({k, v:localStorage.getItem(k)}));
      rec('item12_signOut', {pass: localStorage.getItem('sofra:session')===null && localStorage.getItem('sofra:role:abou-khalil')===null,
        before:beforeKeys, after:afterKeys, gateVisible:/رمز الدخول|Access code/.test(document.body.innerText)});
      st.phase=3; S.set(st);
      return {done:false, nextUrl: location.origin + '/sofra/?r=abou-khalil&t12=1'};
    }
    /* ---------- phase 3: English checkout + chat ---------- */
    if(st.phase===3){
      const en=[...document.querySelectorAll('[data-act="lang"]')][0];
      if(document.documentElement.lang!=='en'&&en){en.click(); await wait(700)}
      const skip=[...document.querySelectorAll('[data-act]')].find(b=>/See the menu|بس بدي شوف/.test(b.textContent)); if(skip)skip.click();
      await wait(500);
      document.querySelector('.dish').click(); await wait(700);
      click('[data-act="additem"]'); await wait(800);
      click('[data-act="cartbtn"]'); await wait(900);
      const sheetTxt=txt(document.querySelector('#sheet'));
      const chips=[...document.querySelectorAll('#areaChips .mod')].map(c=>c.textContent.trim());
      rec('item3_englishCheckout', {pass: !/Paiement|Espèces|Vous serez|livraison/i.test(sheetTxt), renderedText: sheetTxt.slice(0,1200)});
      rec('item8_englishAreas', {pass: chips.length>0 && chips.every(c=>!/[\u0600-\u06FF]/.test(c)), chips:chips});
      rec('item9_allAreas', {pass: chips.length===5, chips:chips, expectedAreas:5});
      /* chat: one message, note must be clean */
      const cbClose=document.querySelector('#sheet .sheet-back'); if(cbClose)cbClose.click();
      await wait(600);
      const chatBtn=document.querySelector('[data-act="chatsheet"]'); if(chatBtn)chatBtn.click();
      await wait(800);
      const inp=document.querySelector('#sheet .chat-input-field');
      if(inp){
        inp.value='I want fried kibbeh';
        document.querySelector('#sheet form.chat-input').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
        await wait(1600);
      }
      const cartRaw=localStorage.getItem('sofra:cart:abou-khalil');
      let cart=[]; try{cart=JSON.parse(cartRaw); if(cart&&cart.v)cart=cart.v}catch(e){}
      const sendBtn=document.querySelector('#sheet .chat-send svg path');
      rec('item7_chat', {pass: Array.isArray(cart)&&cart.every(l=>!l.note), cart:cart.map(l=>({id:l.id,qty:l.qty,note:l.note})),
        sendIconPath: sendBtn?sendBtn.getAttribute('d'):null, placeholder: (document.querySelector('#sheet .chat-input-field')||{}).placeholder||null,
        noteRule:'a line note must be empty unless the customer asked for a change'});
      st.phase=4; S.set(st);
      return {done:false, nextUrl: location.origin + '/sofra/?r=chark&v=admin&t12=1'};
    }
    /* ---------- phase 4: cross-restaurant gate + LBP rate ---------- */
    if(st.phase===4){
      const t=document.body.innerText;
      const gate=/رمز الدخول|Access code/.test(t);
      rec('item4_crossRestaurant', {pass: gate && !/Sales today|مبيعات اليوم/.test(t), gateShown:gate, dashboardShown:/Sales today|مبيعات اليوم/.test(t),
        storedSession: !!localStorage.getItem('sofra:session'), storedCharkRole: localStorage.getItem('sofra:role:chark')});
      const inp0=document.querySelector('input[inputmode=one-time-code]');
      if(gate && inp0){
        inp0.value='7712'; inp0.dispatchEvent(new Event('input',{bubbles:true}));
        const b=[...document.querySelectorAll('button')].find(x=>/دخول|Sign in/.test(x.textContent)); if(b)b.click();
        await wait(2200);
        click('[data-act="tab"][data-val="settings"]'); await wait(900);
        const labels=[...document.querySelectorAll('label')].map(l=>l.textContent.trim());
        const rateLabel=labels.find(l=>/Rate|سعر/.test(l))||null;
        const preview=[...document.querySelectorAll('.row .b')].map(e=>e.textContent.trim()).find(x=>/≈/.test(x))||null;
        rec('item10_rate', {pass: !!rateLabel && /1 USD/.test(rateLabel) && !!preview, rateLabel:rateLabel, preview:preview,
          rateInput: (document.getElementById('secRate')||{}).value||null});
        const lo=[...document.querySelectorAll('[data-act="logout"]')][0]; if(lo)lo.click(); await wait(800);
      }
      st.phase=5; S.set(st);
      return {done:true, result: st.out};
    }
    return {done:true, result: st.out};
  };
  window.resetTwelve=function(){sessionStorage.removeItem(KEY)};
})();
