(() => {
    const el = id => document.getElementById(id);
    const fee = key => el('room-fees-' + key);
    const panel = el('voice-panel'), mic = el('voice-mic'), input = el('voice-text');
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    const signedIn = () => document.body.classList.contains('authenticated');
    const report = text => { el('voice-status').textContent = text; };
    const historyKey = 'voice-failures-v1';
    const historyBox = el('voice-log-text');
    function historyItems() {
        const items = JSON.parse(localStorage.getItem(historyKey) || '[]');
        return Array.isArray(items) ? items : [];
    }
    function showHistory() {
        stop();
        el('voice-examples').hidden = true;
        el('voice-log').hidden = false;
        try {
            const items = historyItems();
            historyBox.value = items.join('\n\n');
            report(items.length ? items.length+' lệnh chưa thực hiện' : 'Chưa có lệnh lỗi.');
        } catch { report('Không đọc được lịch sử trên thiết bị.'); }
    }
    el('voice-history').onclick = () => {
        if (el('voice-log').hidden) showHistory();
        else el('voice-log').hidden = true;
    };
    el('voice-copy').onclick = async () => {
        if (!historyBox.value || !signedIn()) return;
        try {
            await navigator.clipboard.writeText(historyBox.value);
            report('Đã sao chép. Dán vào cuộc trò chuyện để phân tích.');
        } catch {
            historyBox.focus();
            historyBox.select();
            report('Hãy chọn Sao chép trên thiết bị.');
        }
    };
    el('voice-clear').onclick = () => {
        if (!signedIn() || !confirm('Xóa lịch sử lệnh lỗi trên thiết bị này?')) return;
        localStorage.removeItem(historyKey);
        showHistory();
    };
    const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
        .replace(/đ/g,'d').replace(/[.!?]+$/,'').trim().replace(/\s+/g,' ');
    let recognition, selected, savedKey, choices = [];
    let listening = false, restart, pending, emptySessions = 0;
    const auto = el('voice-auto');
    const tabs = new Map([
        ['trang chu','home'], ['nguoi thue','tenants'], ['danh sach nguoi thue','tenants'],
        ['nguoi thue phong','tenants'], ['danh sach phong','rooms'], ['phong','rooms'],
        ['tra phong','moveout'], ['xuat phieu thu','print-receipt'], ['in phieu thu','print-receipt'],
        ['xuat file','export'], ['xuat excel','export']
    ]);

    function number(raw) {
        const s = raw.replace(/ dong$| vnd$| ?₫$/,'').trim().replace(/ngan/g,'nghin');
        if (!s || /^(le|linh|ruoi)$/.test(s)) return NaN;
        if (/^(mien phi|khong)$/.test(s)) return 0;
        if (/^\d{1,3}([., ]\d{3})+$/.test(s)) return Number(s.replace(/\D/g,''));
        const digits = ['khong','mot','hai','ba','bon','nam','sau','bay','tam','chin'];
        const words = s.replace(/\btu\b/g,'bon').replace(/\blam\b/g,'nam')
            .replace(/(\d)(trieu|nghin)/g,'$1 $2').split(' ');
        let sum = 0, part = 0, last = null, scale = Infinity;
        for (const word of words) {
            if (/^\d+([,.]\d+)?$/.test(word) || digits.includes(word)) {
                const n = digits.includes(word) ? digits.indexOf(word) : Number(word.replace(',','.'));
                if (last !== null && n > 9) return NaN;
                last = (last ?? 0) * 10 + n;
            } else if (word === 'tram' && last !== null) {
                part += last * 100; last = null;
            } else if (word === 'muoi') {
                part += (last ?? 1) * 10; last = null;
            } else if (word === 'trieu' || word === 'nghin') {
                const unit = word === 'trieu' ? 1000000 : 1000;
                if (scale <= unit || (!part && last === null)) return NaN;
                scale = unit;
                sum += (part + (last ?? 0)) * unit;
                part = 0; last = null;
            } else if (word === 'ruoi' && Number.isFinite(scale) && s.endsWith(' ruoi')) {
                return sum + scale / 2;
            } else if (!['le','linh'].includes(word)) return NaN;
        }
        if (sum && (part || last) && scale === 1000000 && part + (last ?? 0) < 1000) return NaN;
        return sum + part + (last ?? 0);
    }

    function period(s) {
        const parts = s.replace(/^tu /,'').split(/ den /);
        if (parts.length !== 2) return;
        const dates = parts.map(p => p.replace(/^ngay /,'').replace(/ (thang|nam) /g,'/')
            .replace(/\s*([/-])\s*/g,'/').match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/));
        if (!dates.every(Boolean)) return;
        const [a,b] = dates;
        const cross = Number(a[2]) > Number(b[2]) ? 1 : 0;
        const year = Number(a[3]) || (b[3] ? Number(b[3])-cross : new Date().getFullYear());
        const iso = (m,y) => [y,m[2].padStart(2,'0'),m[1].padStart(2,'0')].join('-');
        const result = [iso(a,year),iso(b,Number(b[3]) || year+cross)];
        if (result[0] <= result[1] && result.every(d => Number.isFinite(Date.parse(d)) &&
            new Date(d).toISOString().startsWith(d))) return result;
    }

    function openTenant(tenant, action, fail) {
        const latest = getLatestReceiptDataForTenant(tenant.id);
        if (action === 'copy' && !latest) return fail('Người thuê chưa có phiếu thu để sao chép.');
        selected = tenant.id;
        savedKey = null;
        showTenantDetails(selected);
        if (action !== 'find') document.body.appendChild(fee('modal'));
        if (action === 'copy') openTimeGroupCopyModal(latest.fromDate+' đến '+latest.toDate,latest.items,selected);
        if (action === 'new') openRoomFeesModal(selected,{mode:'add'});
        report(tenant.name+' · '+(getRoomById(tenant.roomId)?.name || '')+
            (action === 'find' ? '. Nói “Tạo phiếu thu” hoặc “Copy phiếu gần nhất”.' : '. Kiểm tra kỳ thu và nhập chỉ số mới.'));
    }

    function choose(name, action, fail) {
        let matches = getTenantsFromLocalStorage().filter(t => t.roomId && !isTenantMovedOut(t) &&
            (name ? (' '+norm(t.name)).endsWith(' '+name) : t.id === selected));
        if (!matches.length) return fail('Chưa tìm thấy người đang thuê. Hãy nói tên đầy đủ.');
        if (matches.length === 1) return openTenant(matches[0],action, fail);
        report('Có nhiều người trùng tên. Chạm để chọn đúng phòng.');
        choices = matches;
        for (const t of matches) {
            const btn = document.createElement('button'), room = getRoomById(t.roomId);
            btn.textContent = [t.name,room?.name,getHouseById(room?.houseId)?.name].join(' · ');
            btn.onclick = () => commandChoice(t,action, fail);
            el('voice-status').append(btn);
        }
    }
    function commandChoice(t,action, fail) {
        if (signedIn() && choices.includes(t) && !editing()) openTenant(t,action, fail);
    }
    const editing = () => fee('modal').style.display !== 'none' && fee('modal').getClientRects().length > 0;
    function run(raw) {
        if (!signedIn() || panel.hidden || !raw.trim()) return;
        el('voice-log').hidden = true;
        const screen = el('quick-receipt-modal') ? 'Xem phiếu' : editing() ? fee('modal-title').textContent :
            document.querySelector('nav a.active')?.textContent.trim() || 'Ứng dụng';
        const fail = reason => {
            try {
                const items = historyItems();
                items.unshift(new Date().toLocaleString('vi-VN')+' · '+screen+'\nLệnh: '+raw.trim()+'\nLý do: '+reason);
                localStorage.setItem(historyKey, JSON.stringify(items.slice(0,100)));
                report(reason);
            } catch { report(reason+' Không lưu được lịch sử.'); }
        };
        try { execute(raw, fail); }
        catch (error) {
            console.error(error);
            fail('Lỗi khi xử lý lệnh. Kiểm tra màn hình trước khi thử lại.');
        }
    }
    function execute(raw, fail) {
        choices = [];
        raw = raw.trim().replace(/\s+/g,' ');
        raw = raw.replace(/^(?:hãy|vui lòng|giúp tôi|cho tôi)\s+/i,'');
        let s = norm(raw);
        el('voice-examples').hidden = true;
        if (/^(lenh mau|huong dan|tro giup|mo lenh mau)$/.test(s)) return showHelp();
        if (/^(mo )?(lenh loi|lenh chua hieu|lich su lenh loi)$/.test(s)) return showHistory();
        if (/^(dong phieu|dong ban xem|dong xem truoc)$/.test(s)) {
            const closeBtn = document.querySelector('#quick-receipt-modal .quick-close-btn') || el('back-to-receipt-form-btn');
            if (!closeBtn?.getClientRects().length) return fail('Chưa mở bản xem phiếu.');
            closeBtn.click();
            return report('Đã đóng bản xem phiếu.');
        }
        if (/^(dung nghe|tam dung|ket thuc)$/.test(s)) return close();
        const destination = s.replace(/^(?:hay )?(?:mo|ve|vao|den|chuyen sang|chuyen den|quay ve) (?:lai )?/, '')
            .replace(/^(tab|tap|the|muc|giao dien|trang(?! chu)) /,'');
        const tab = tabs.get(destination);
        if (tab) {
            if (editing() || document.querySelector('.quick-receipt-modal') ||
                [...document.querySelectorAll('.modal')].some(m => m.getClientRects().length))
                return fail('Hãy đóng biểu mẫu đang mở trước khi chuyển tab.');
            const link = el('nav-' + tab);
            link.click();
            window.scrollTo(0,0);
            report('Đã mở ' + link.textContent.trim());
            return;
        }
        if (/^(xuat|tai|luu) (png|p n g|anh|anh phieu thu|anh png)$/.test(s)) {
            const btn = document.querySelector('#quick-receipt-modal .quick-export-btn') || el('export-png-preview-btn');
            if (btn?.getClientRects().length) { btn.click(); return report('Đang xuất ảnh phiếu đang xem.'); }
            if (editing()) return fail('Hãy lưu phiếu trước khi xuất.');
            if (!savedKey) return fail('Hãy mở phiếu cần xuất trước.');
            preview(fail);
            document.querySelector('#quick-receipt-modal .quick-export-btn')?.click();
            return;
        }
        if (el('quick-receipt-modal')) return fail('Đóng bản xem phiếu trước khi nhập lệnh khác.');
        if (!editing()) {
            if (/^xem (phieu|phieu thu|truoc|phieu gan nhat)$/.test(s)) return preview(fail);
            s = s.replace(/^(xem chi tiet|xem thong tin|tim kiem) /,'tim ')
                .replace(/^(tao|lap) moi phieu thu /,'tao phieu thu ')
                .replace(/^(co pi|cop pi|copy va tao moi|sao chep va tao moi)\b/,'copy')
                .replace(/ phieu (thu )?moi nhat /,' phieu gan nhat ');
            const match = s.match(/^(tao phieu thu(?: moi)?|lap phieu thu(?: moi)?|thu tien phong|copy|sao chep|tim|mo)(?: phieu(?: thu)?(?: gan nhat| thang truoc| cu)?)?(?: cho| cua| nguoi thue)?(?: (.+))?$/);
            if (match) return choose(match[2], /^(copy|sao)/.test(s)?'copy':/^(tim|mo)/.test(s)?'find':'new', fail);
            return fail('Thử nói “Tạo phiếu thu mới cho Quốc” hoặc “Copy phiếu gần nhất cho Quốc”.');
        }
        if (fee('modal').classList.contains('inline-room-fees') || fee('modal').hasAttribute('data-editing-time-key'))
            return fail('Hãy mở phiếu thu mới để nhập bằng giọng nói.');
        const tenant = getTenantById(fee('tenant-id').value);
        if (!tenant || isTenantMovedOut(tenant)) return fail('Kiểm tra lại người thuê.');
        if (selected !== tenant.id) savedKey = null;
        selected = tenant.id;
        if (/^(huy phieu|huy nhap|dong bieu mau)$/.test(s)) {
            if (confirm('Bỏ nội dung phiếu đang nhập của '+tenant.name+'?')) {
                el('cancel-room-fees-btn').click();
                report('Đã hủy nhập phiếu.');
            }
            return;
        }
        if (/^(copy|sao chep) phieu( thu)?( thang truoc| gan nhat| cu)?$/.test(s)) {
            if (confirm('Thay nội dung đang nhập bằng bản sao phiếu gần nhất của '+tenant.name+'?')) choose('', 'copy', fail);
            return;
        }
        const from = fee('from-date'), to = fee('to-date');
        s = s.replace(/^(ky thu|ky thanh toan|thoi gian tinh phi) /,'').replace(/ toi ngay /,' den ngay ');
        const single = s.match(/^(tu ngay|den ngay|ngay bat dau|ngay ket thuc) (?:la )?(.+)$/);
        if (single && !s.includes(' den ')) {
            const date = period(single[2]+' den '+single[2]);
            if (!date) return fail('Hãy đọc đủ ngày, tháng và năm.');
            const field = ['tu ngay','ngay bat dau'].includes(single[1]) ? from : to;
            field.value = date[0];
            return report('Kỳ thu '+from.value+' đến '+to.value);
        }
        if (/^(tu |ngay )/.test(s)) {
            const dates = period(s);
            if (!dates) return fail('Kiểm tra ngày. Ví dụ “Từ ngày 10/01/2027 đến ngày 09/02/2027”.');
            [from.value,to.value] = dates;
            return report('Kỳ thu '+dates.map(d=>d.split('-').reverse().join('/')).join(' đến '));
        }
        const total = fee('total').value+' đồng';
        if (/^(doc (lai )?)?tong( tien| cong)?( la)?( bao nhieu)?$/.test(s)) {
            report(total);
            if (window.speechSynthesis) {
                const speech = new SpeechSynthesisUtterance(fee('total').dataset.value+' đồng');
                speech.lang = 'vi-VN';
                window.speechSynthesis.speak(speech);
            }
            return;
        }
        if (/^luu( phieu( thu)?)?$/.test(s)) {
            if (!from.value || !to.value || from.value > to.value) return fail('Kiểm tra lại kỳ thu.');
            if (!(Number(fee('total').dataset.value) > 0)) return fail('Tổng tiền bằng 0. Kiểm tra phiếu và lưu bằng nút trên biểu mẫu.');
            const key = from.value+' đến '+to.value;
            if (!confirm('Lưu phiếu của '+tenant.name+' · '+fee('room-id').textContent+'?\n'+key+'\nTổng '+total)) return report('Chưa lưu. Bạn có thể nhập tiếp.');
            saveRoomFees();
            if (editing()) return fail('Chưa lưu. Kiểm tra lại phiếu.');
            savedKey = key;
            return report('Đã lưu trên thiết bị. Nói “Xem phiếu” hoặc “Xuất PNG”.');
        }

        const types = {dien:'electricity',nuoc:'water',phong:'rent',rac:'garbage',internet:'internet',mang:'internet',chung:'general'};
        const note = s.match(/^(luu y|ghi chu)(?: (?:tien )?(dien|nuoc|phong|rac|internet|mang|chung))? +/);
        if (note) {
            const field = fee(types[note[2] || 'chung']+'-notes');
            field.value = raw.slice(note[0].length).replace(/^[: ,]+/,'');
            field.scrollIntoView({block:'center'});
            return report('Lưu ý đã nhập · '+field.value);
        }
        s = s.replace(/^(nhap|sua|doi|cap nhat) /,'').replace(/ (thanh|bang) /,' la ')
            .replace(/^(?:chi so )?(dien|nuoc) (cu|moi) /,'chi so $1 $2 ')
            .replace(/^chi so (cu|moi) (dien|nuoc) /,'chi so $2 $1 ')
            .replace(/^gia (dien|nuoc) /,'don gia $1 ')
            .replace(/^(?:tien )?(wifi|wi-fi|wi fi) /,'tien mang ')
            .replace(/^phi (rac|internet|mang) /,'tien $1 ');
        const meter = s.match(/^(chi so|don gia) (dien|nuoc)(?: (moi|cu))? (?:la )?(.+)$/);
        const price = s.match(/^(?:tien )?(dien|nuoc|phong|rac|internet|mang) (?:nhap truc tiep |la )?(.+)$/);
        if (!meter && !price) return fail('Chưa hiểu lệnh. Bấm “Lệnh mẫu” để xem cách nói.');
        const type = types[meter ? meter[2] : price[1]];
        const value = number(meter ? meter[4] : price[2]);
        if (!Number.isSafeInteger(value) || value < 0 || value > 999999999) return fail('Chưa rõ con số. Hãy đọc lại hoặc nhập bằng chữ số.');
        if (['electricity','water'].includes(type)) {
            const method = meter ? 'consumption' : 'direct';
            const radio = document.querySelector('input[name="'+type+'-method"][value="'+method+'"]');
            if (!radio.checked) radio.click();
        }
        const suffix = meter ? (meter[1]==='don gia'?'unit-price':meter[3]==='cu'?'old-index':'new-index') : 'direct-amount';
        const field = fee(type==='rent'?'room-price':['garbage','internet'].includes(type)?type:type+'-'+suffix);
        field.value = meter ? value : formatCurrency(value);
        if (!meter) field.dataset.value = value;
        calculateTotalRoomFees();
        field.scrollIntoView({block:'center'});
        report(tenant.name+' · '+raw+' → '+formatCurrency(value)+(meter && suffix!=='unit-price'?'':' đ'));
    }

    function preview(fail) {
        const latest = selected && getLatestReceiptDataForTenant(selected);
        if (!latest) return fail('Hãy chọn người thuê có phiếu thu.');
        viewRoomFeeReceipt(savedKey || latest.fromDate+' đến '+latest.toDate,latest.items,selected);
        report('Đang xem phiếu. Nói “Xuất PNG” để tải ảnh.');
    }
    function stop() {
        listening = false;
        clearTimeout(restart);
        clearTimeout(pending);
        const active = recognition;
        recognition = null;
        active?.abort();
        mic.classList.remove('listening');
        mic.textContent = '🎙️ Nói tiếp';
    }
    function close() {
        stop();
        historyBox.value = '';
        el('voice-log').hidden = true;
        panel.hidden = true;
        input.value = '';
        selected = savedKey = null;
        choices = [];
        report('');
    }
    function listen() {
        if (!signedIn()) return;
        el('voice-log').hidden = true;
        if (listening) { stop(); return report('Đã dừng nghe.'); }
        el('voice-examples').hidden = true;
        if (!Speech) {
            auto.checked = true;
            input.focus();
            return report('Dùng micro bàn phím. Lệnh sẽ tự chạy sau 2 giây ngừng nhập.');
        }
        listening = true;
        clearTimeout(pending);
        input.blur();
        emptySessions = 0;
        input.value = '';
        window.speechSynthesis?.cancel();
        report('Đang nghe liên tục. Thử nói “Mở tab Người thuê”.');
        startSession();
    }
    function startSession() {
        if (!listening || document.hidden || panel.hidden || !signedIn()) return stop();
        try {
            const rec = recognition = new Speech();
            let next = 0;
            rec.lang = 'vi-VN';
            rec.continuous = true;
            rec.interimResults = false;
            rec.onresult = event => {
                for (let i = Math.max(next,event.resultIndex || 0); i < event.results.length; i++) {
                    if (recognition !== rec || !event.results[i].isFinal) return;
                    next = i + 1;
                    emptySessions = 0;
                    input.value = event.results[i][0].transcript.trim();
                    run(input.value);
                }
            };
            rec.onerror = e => {
                if (recognition !== rec) return;
                if (e.error === 'no-speech') return;
                stop();
                auto.checked = true;
                report(e.error === 'not-allowed' ? 'Hãy cho phép dùng micro trong cài đặt trình duyệt hoặc đọc bằng bàn phím.' : 'Không nhận được giọng nói. Thử lại hoặc dùng micro bàn phím.');
            };
            rec.onend = () => {
                if (recognition !== rec) return;
                recognition = null;
                if (!next && ++emptySessions >= 3) {
                    stop();
                    return report('Không nghe thấy lệnh. Bấm Nói tiếp để bật lại.');
                }
                restart = setTimeout(startSession, 400);
            };
            rec.start();
            mic.textContent = 'Dừng nghe';
            mic.classList.add('listening');
        } catch {
            stop();
            auto.checked = true;
            report('Không mở được micro. Hãy dùng bàn phím để nhập lệnh.');
        }
    }
    el('voice-open').onclick = () => {
        if (!signedIn()) return;
        panel.hidden = false;
        listen();
    };
    mic.onclick = listen;
    el('voice-close').onclick = close;
    const examples = {
        'Điều hướng': ['Về trang chủ','Mở tab Người thuê','Mở danh sách phòng','Chuyển sang Trả phòng','Mở tab Xuất phiếu thu','Mở Xuất File','Mở Xuất Excel'],
        'Tìm người đang thuê': ['Tìm Quốc','Tìm người thuê Quốc','Xem chi tiết Quốc','Xem thông tin người thuê Quốc'],
        'Tạo và sao chép phiếu thu': ['Tạo phiếu thu mới cho Quốc','Lập phiếu thu cho Quốc','Thu tiền phòng cho Quốc','Copy phiếu gần nhất cho Quốc','Sao chép phiếu thu mới nhất của Quốc','Tạo phiếu thu','Copy phiếu tháng trước'],
        'Kỳ thu · nhập trong phiếu mới': ['Từ ngày 10 tháng 1 năm 2027 đến ngày 9 tháng 2 năm 2027','Kỳ thu từ ngày 10/12/2026 đến ngày 09/01/2027','Ngày bắt đầu 10/01/2027','Ngày kết thúc 09/02/2027','Từ ngày 10 tháng 1 năm 2027','Đến ngày 9 tháng 2 năm 2027'],
        'Điện · chỉ số hoặc tiền trực tiếp': ['Chỉ số điện cũ 12000','Chỉ số điện mới 12568','Điện mới 12568','Đơn giá điện 4000','Giá điện 4 nghìn','Tiền điện nhập trực tiếp 350 nghìn','Tiền điện miễn phí'],
        'Nước · chỉ số hoặc tiền trực tiếp': ['Chỉ số nước cũ 492','Chỉ số nước mới 497','Nước mới 497','Đơn giá nước 12000','Tiền nước 70 nghìn','Tiền nước nhập trực tiếp 80000','Tiền nước miễn phí'],
        'Tiền phòng, rác và Internet': ['Tiền phòng 3 triệu rưỡi','Tiền phòng 3 triệu 200 nghìn','Sửa tiền phòng thành 3500000','Tiền rác 25 nghìn','Sửa tiền rác thành 30 nghìn','Phí rác miễn phí','Tiền Internet 50 nghìn','Tiền mạng 60000','Wifi miễn phí'],
        'Ghi chú · thay nội dung ô': ['Lưu ý tiền điện tính theo đồng hồ','Lưu ý tiền nước tính theo người','Lưu ý tiền phòng giảm giá tháng này','Lưu ý tiền rác miễn phí tháng này','Ghi chú Internet đã thanh toán','Lưu ý chung cảm ơn bạn'],
        'Kiểm tra và xác nhận phiếu mới': ['Đọc tổng tiền','Đọc lại tổng tiền','Tổng cộng bao nhiêu','Lưu phiếu thu','Hủy nhập'],
        'Xem phiếu và tải ảnh': ['Xem phiếu','Xem trước','Xuất PNG','Xuất ảnh','Tải ảnh phiếu thu','Đóng bản xem'],
        'Điều khiển micro': ['Mở lệnh mẫu','Trợ giúp','Mở lịch sử lệnh lỗi','Dừng nghe','Tạm dừng','Kết thúc']
    };
    const search = el('voice-search');
    function renderExamples() {
        const query = norm(search.value);
        const groups = el('voice-groups');
        groups.replaceChildren();
        for (const [title, commands] of Object.entries(examples)) {
            const matches = commands.filter(cmd => norm(title+' '+cmd).includes(query));
            if (!matches.length) continue;
            const section = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = title+' ('+matches.length+')';
            section.open = Boolean(query);
            section.append(summary);
            for (const cmd of matches) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = cmd;
                button.onclick = () => {
                    el('voice-examples').hidden = true;
                    input.value = cmd;
                    input.focus();
                    input.select();
                    report('Sửa câu mẫu rồi bấm Gửi.');
                };
                section.append(button);
            }
            groups.append(section);
        }
        if (!groups.childElementCount) groups.textContent = 'Không tìm thấy. Thử từ ngắn hơn.';
    }
    function showHelp() {
        stop();
        el('voice-log').hidden = true;
        search.value = '';
        renderExamples();
        el('voice-examples').hidden = false;
        report('Micro tạm dừng. Chọn nhóm lệnh hoặc tìm theo từ khóa.');
        panel.scrollTop = 0;
    }
    search.oninput = renderExamples;
    el('voice-help').onclick = () => {
        if (el('voice-examples').hidden) showHelp();
        else el('voice-examples').hidden = true;
    };
    el('voice-form').onsubmit = e => {
        e.preventDefault();
        stop();
        input.blur();
        const raw = input.value;
        input.value = '';
        run(raw);
    };
    auto.onchange = () => clearTimeout(pending);
    input.onfocus = () => {
        if (listening) { stop(); input.select(); report('Đã tạm dừng micro để nhập lệnh.'); }
    };
    input.oninput = event => {
        clearTimeout(pending);
        if (!auto.checked || event.isComposing || !input.value.trim()) return;
        pending = setTimeout(() => {
            const raw = input.value;
            input.value = '';
            run(raw);
        }, 2000);
    };
    document.addEventListener('visibilitychange', () => { if (document.hidden) { stop(); report('Đã dừng nghe.'); } });
    new MutationObserver(() => { if (!signedIn()) close(); }).observe(document.body,{attributes:true,attributeFilter:['class']});
})();
