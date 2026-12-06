
(function(){
  // Hero video: phải chuyển động thật — tự phát, lặp, tắt tiếng, inline.
  // Chỉ đứng yên khi người xem bật giảm chuyển động (khi đó ẩn video, hiện ảnh poster tĩnh).
  var heroVideo=document.querySelector('.hero-video');
  var reduceMotion=window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(heroVideo && reduceMotion){
    heroVideo.removeAttribute('autoplay');
    heroVideo.pause();
    heroVideo.style.display='none';
  } else if(heroVideo){
    // Đặt muted bằng JS (không chỉ thuộc tính HTML): nhiều trình duyệt/webview chỉ cho
    // autoplay khi trạng thái tắt tiếng được đặt qua JS, nếu không video đứng ở poster.
    heroVideo.muted=true;
    heroVideo.defaultMuted=true;
    heroVideo.setAttribute('muted','');
    heroVideo.playsInline=true;
    var heroInView=true;
    // Video chỉ bắt đầu tải/phát SAU khi trang load xong: 700KB video không được
    // tranh băng thông/CPU với ảnh LCP + font lúc tải trang (poster hiện trước, giống hệt frame đầu).
    var pageLoaded=(document.readyState==='complete');
    function tryPlay(){
      if(!pageLoaded || !heroInView || !heroVideo.paused) return;
      var p=heroVideo.play();
      if(p && p.catch) p.catch(function(){ /* bị chặn autoplay: thử lại ở tương tác đầu tiên */ armRetry(); });
    }
    var retryArmed=false;
    function armRetry(){
      if(retryArmed) return; retryArmed=true;
      var kick=function(){ tryPlay(); };
      ['pointerdown','touchstart','keydown','scroll'].forEach(function(ev){
        window.addEventListener(ev, kick, {passive:true});
      });
    }
    if(!pageLoaded){
      window.addEventListener('load', function(){ pageLoaded=true; tryPlay(); });
    }
    heroVideo.addEventListener('canplay', tryPlay);
    if('IntersectionObserver' in window){
      new IntersectionObserver(function(entries){
        heroInView=entries[0].isIntersecting;
        if(heroInView) tryPlay(); else heroVideo.pause();
      },{threshold:0.05}).observe(heroVideo);
    }
    document.addEventListener('visibilitychange', function(){
      if(document.hidden) heroVideo.pause(); else tryPlay();
    });
    tryPlay();
  }

  // Pricing toggle
  var monthly=false;
  var btnM=document.getElementById('btnMonthly'), btnY=document.getElementById('btnYearly');
  var proPrice=document.getElementById('proPrice'), proPer=document.getElementById('proPer'), proSub=document.getElementById('proSub');
  function renderPrice(){
    btnM.classList.toggle('on', monthly); btnY.classList.toggle('on', !monthly);
    if(monthly){ proPrice.textContent='99.000đ'; proPer.textContent=' /tháng'; proSub.textContent='Đóng từng tháng, hủy gia hạn bất cứ lúc nào'; }
    else { proPrice.textContent='990.000đ'; proPer.textContent=' /năm'; proSub.textContent='Tương đương 82.500đ/tháng, tặng 2 tháng so với đóng lẻ'; }
  }
  btnM.addEventListener('click', function(){ monthly=true; renderPrice(); });
  btnY.addEventListener('click', function(){ monthly=false; renderPrice(); });
  renderPrice();

  // Plan preselect from pricing cards
  var planSel=document.getElementById('fPlan');
  document.querySelectorAll('[data-plan]').forEach(function(el){
    el.addEventListener('click', function(){
      var v=el.getAttribute('data-plan');
      for(var i=0;i<planSel.options.length;i++){ if(planSel.options[i].value===v){ planSel.selectedIndex=i; break; } }
    });
  });

  // FAQ accordion
  document.querySelectorAll('.faq-item').forEach(function(item){
    var q=item.querySelector('.faq-q');
    q.addEventListener('click', function(){
      var open=item.classList.contains('open');
      document.querySelectorAll('.faq-item.open').forEach(function(o){ o.classList.remove('open'); o.querySelector('.faq-q').setAttribute('aria-expanded','false'); });
      if(!open){ item.classList.add('open'); q.setAttribute('aria-expanded','true'); }
    });
  });

  // Lead form
  var form=document.getElementById('leadForm');
  form.addEventListener('submit', function(ev){
    ev.preventDefault();
    var name=document.getElementById('fName').value.trim();
    var phoneRaw=document.getElementById('fPhone').value.replace(/[\s.\-]/g,'');
    var school=document.getElementById('fSchool').value.trim();
    var classes=document.getElementById('fClasses').value;
    var plan=planSel.value;
    var note=document.getElementById('fNote').value.trim();
    var ok=true;
    var eName=document.getElementById('eName'), ePhone=document.getElementById('ePhone');
    eName.classList.remove('show'); ePhone.classList.remove('show');
    document.getElementById('fName').classList.remove('err');
    document.getElementById('fPhone').classList.remove('err');
    if(name.length<2){ eName.classList.add('show'); document.getElementById('fName').classList.add('err'); ok=false; }
    if(!/^0\d{9}$/.test(phoneRaw)){ ePhone.classList.add('show'); document.getElementById('fPhone').classList.add('err'); ok=false; }
    if(!ok) return;
    var lines=[
      'ĐĂNG KÝ DÙNG THỬ MẦM VĂN (14 ngày · 0đ)',
      'Họ tên giáo viên: '+name,
      'Số điện thoại/Zalo: '+phoneRaw,
      'Trường: '+(school||'(chưa cung cấp)'),
      'Số lớp đang dạy: '+classes,
      'Gói quan tâm: '+plan
    ];
    if(note) lines.push('Nhu cầu thêm: '+note);
    document.getElementById('leadSummary').textContent=lines.join('\n');
    form.style.display='none';
    var s=document.getElementById('leadSuccess');
    s.style.display='block';
    s.scrollIntoView({behavior:'smooth', block:'center'});
  });
  document.getElementById('copyBtn').addEventListener('click', function(){
    var text=document.getElementById('leadSummary').textContent;
    function done(){ var ok=document.getElementById('copyOk'); ok.style.display='inline'; setTimeout(function(){ ok.style.display='none'; },2500); }
    if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(text).then(done, done); }
    else {
      var ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select();
      try{ document.execCommand('copy'); }catch(e){}
      document.body.removeChild(ta); done();
    }
  });

  // Reveal khi cuộn: mờ dần + trồi lên nhẹ, mỗi phần tử chạy một lần.
  // Chỉ bật khi trình duyệt hỗ trợ IntersectionObserver và người dùng không bật giảm chuyển động;
  // ngoài hai trường hợp đó không thêm lớp ẩn nào, nội dung hiện đầy đủ như cũ.
  if(!reduceMotion && 'IntersectionObserver' in window){
    var rvEls=Array.prototype.slice.call(document.querySelectorAll(
      '.sec-head, .pain, .mock, .feat, .feat-grid + p, .tree-grid > *, .read-grid > *, .how, .price-card, .price-note, .pol, .faq-item, .form-band, .book-sticker'
    ));
    if(rvEls.length){
      document.documentElement.classList.add('reveal-on');
      // Độ trễ so le theo vị trí trong cùng một hàng/nhóm (tối đa 0,4 giây)
      var rvGroups=new Map();
      rvEls.forEach(function(el){
        el.classList.add('rv');
        var p=el.parentElement;
        var i=rvGroups.get(p)||0;
        rvGroups.set(p,i+1);
        el.style.setProperty('--rvd', Math.min(i*0.09,0.4).toFixed(2)+'s');
      });
      var rvIO=new IntersectionObserver(function(entries){
        entries.forEach(function(en){
          if(en.isIntersecting || en.boundingClientRect.top<0){
            en.target.classList.add('rv-in');
            rvIO.unobserve(en.target);
          }
        });
      },{threshold:0.08, rootMargin:'0px 0px 6% 0px'});
      rvEls.forEach(function(el){ rvIO.observe(el); });
      // Cuộn rất nhanh: phần tử đã lướt qua khỏi nửa trên khung nhìn vẫn được hiện, không bị sót
      var rvTick=false;
      function rvSweep(){
        rvTick=false;
        var vh=window.innerHeight||0;
        rvEls.forEach(function(el){
          if(!el.classList.contains('rv-in') && el.getBoundingClientRect().bottom<vh*0.5){
            el.classList.add('rv-in');
            rvIO.unobserve(el);
          }
        });
      }
      window.addEventListener('scroll', function(){
        if(!rvTick){ rvTick=true; requestAnimationFrame(rvSweep); }
      }, {passive:true});
    }
  }
})();
