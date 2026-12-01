import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AnimatePresence, motion } from 'framer-motion';

function Wizard() {
    const [step, setStep] = useState(1);
    const [formData, setFormData] = useState(() => {
        const saved = localStorage.getItem('letterave_formData');
        if (saved) {
            try {
                return JSON.parse(saved);
            } catch (e) { console.error('Failed to parse local storage', e); }
        }
        return {
            message: '',
            receiverName: '',
            receiverPhone: '',
            receiverAddressDetail: '',
            senderName: '',
            senderPhone: '',
            selectedTemplate: 'manual_typing'
        };
    });

    // State for Postcard 3D flip (Step 1)
    const [isFlipped, setIsFlipped] = useState(false);
    const [selectedFont, setSelectedFont] = useState('handwriting');
    const textareaRef = useRef(null);

    // Mapping for dynamically changing font-family
    const fontMap = {
        'typewriter': "'Courier Prime', monospace",
        'editorial': "'Nanum Myeongjo', serif",
        'handwriting': "'Gowun Dodum', sans-serif"
    };

    // Focus textarea after flip
    useEffect(() => {
        if (isFlipped) {
            // Removed auto-focus so placeholders can be seen.
            // Tracking Step 2: Form Focus (Start Postcard)
            if (typeof window.sendTrackingEvent === 'function') {
                window.sendTrackingEvent('start_write_postcard');
            }
        }
    }, [isFlipped]);

    // Auto-save to localStorage whenever formData changes
    useEffect(() => {
        localStorage.setItem('letterave_formData', JSON.stringify(formData));
    }, [formData]);

    const handleChange = (e) => {
        const { name, value } = e.target;
        if (name === 'message' && value.length > 150) return; // Enforce 150 char limit

        let processedValue = value;
        if (name === 'receiverName' || name === 'senderName') {
            // 숫자와 특수문자 차단 (한글 완성/자모, 영문, 공백 허용)
            processedValue = value.replace(/[^가-힣ㄱ-ㅎㅏ-ㅣa-zA-Z\s]/g, '');
        } else if (name === 'receiverPhone' || name === 'senderPhone') {
        // 숫자만 남기고 하이픈 포맷팅
        const onlyNums = value.replace(/[^\d]/g, '');
        if (onlyNums.length <= 3) processedValue = onlyNums;
        else if (onlyNums.length <= 7) processedValue = `${onlyNums.slice(0, 3)}-${onlyNums.slice(3)}`;
        else processedValue = `${onlyNums.slice(0, 3)}-${onlyNums.slice(3, 7)}-${onlyNums.slice(7, 11)}`;
    }

    // Stop placeholder animation on manual typing
    if (name === 'message' && value.length > 0) {
        setIsPlaceholderVisible(false);
    }

    // Scroll Height Rollback Logic for message overflow
        if (name === 'message' && textareaRef.current) {
            const el = textareaRef.current;
            // Temporary apply value to check height
            const currentVal = el.value;
            el.value = processedValue;
            const isOverflowing = el.scrollHeight > el.clientHeight && dynamicFontSize <= 12;
            el.value = currentVal; // revert
            if (isOverflowing) return; // Ignore input if it fundamentally breaks layout at min-size
        }

        setFormData(prev => ({ ...prev, [name]: processedValue }));
    };

    const handleKeyDown = (e) => {
        if (e.target.name === 'message' && e.key === 'Enter') {
            const lines = e.target.value.split('\n').length;
            if (lines >= 5) {
                e.preventDefault(); // Block more than 5 explicit line breaks
            }
        }
    };

    const nextStep = () => {
        if (step === 1 && typeof window.sendTrackingEvent === 'function') {
            // Tracking Step 3: Complete Step 1 / Move to Step 2
            window.sendTrackingEvent('complete_write_step_1');
        }
        setStep((prev) => Math.min(prev + 1, 3));
    };
    const prevStep = () => setStep((prev) => Math.max(prev - 1, 1));

    const getTextSizeClass = (length) => {
        if (length > 110) return 'text-sm leading-relaxed';
        if (length > 60) return 'text-base leading-relaxed';
        return 'text-lg leading-loose';
    };

    // Dynamic Font Scaling Logic
    const [dynamicFontSize, setDynamicFontSize] = useState(18); // Default text-lg is 18px

    useEffect(() => {
        if (textareaRef.current) {
            const el = textareaRef.current;
            // Reset to measure
            el.style.fontSize = '18px';

            let currentSize = 18;
            // While text is overflowing and font size is above minimum (12px)
            while (el.scrollHeight > el.clientHeight && currentSize > 12) {
                currentSize -= 1;
                el.style.fontSize = `${currentSize}px`;
            }

            setDynamicFontSize(currentSize);

            // If even at 12px it overflows, we can't type more.
            // This creates a physical boundary stop.
        }
    }, [formData.message, selectedFont]);

    // Postcode logic removed

    // Motion Placeholder Logic (Typing Effect)
    const templates = [
        "문득 네 생각이 나서 엽서를 보내.",
        "나에게 쓰는 편지. 이 엽서가 도착할 즈음의 나는...",
        "지금까지 정말 수고 많았어. 참 잘하고 있어.",
        "이거 좀 특이해서 한 번 보내봐. 엽서 받고 웃으라고.",
        "늘 고맙고 미안해. 앞으로도 잘 부탁해.",
        "오랜만에 안부 전해. 조만간 얼굴 보고 밥이나 먹자.",
        "요즘 많이 바쁘지? 다치지 말고 항상 건강해라.",
        "거창한 이유는 없어. 그냥 네가 좋아할 것 같아서 골랐어."
    ];
    const [placeholderIndex, setPlaceholderIndex] = useState(0);
    const [isPlaceholderVisible, setIsPlaceholderVisible] = useState(true);
    const [displayedText, setDisplayedText] = useState("");

    useEffect(() => {
        if (!isFlipped || !isPlaceholderVisible || formData.message.length > 0) return;

        let isMounted = true;
        let currentText = "";
        let isDeleting = false;
        let loopNum = 0;
        let typingTimer;

        const tick = () => {
            if (!isMounted) return;

            const fullText = templates[loopNum % templates.length];
            const typeSpeed = 500 / fullText.length; // 500ms total type in/out time

            if (isDeleting) {
                currentText = fullText.substring(0, currentText.length - 1);
            } else {
                currentText = fullText.substring(0, currentText.length + 1);
            }

            setDisplayedText(currentText);

            let delta = typeSpeed;

            if (!isDeleting && currentText === fullText) {
                // Hold for 2s at the end of typing
                delta = 2000;
                isDeleting = true;
            } else if (isDeleting && currentText === "") {
                // Pause for 0.5s before typing next
                isDeleting = false;
                loopNum++;
                setPlaceholderIndex(loopNum % templates.length);
                delta = 500;
            }

            typingTimer = setTimeout(tick, delta);
        };

        typingTimer = setTimeout(tick, 500); // initial small pause

        return () => {
            isMounted = false;
            clearTimeout(typingTimer);
        };
    }, [isFlipped, isPlaceholderVisible, formData.message.length]);

    const handleTapToAdopt = (selectedText, index) => {
        setFormData(prev => ({ ...prev, message: selectedText, selectedTemplate: `template_${index + 1}` }));
        setIsPlaceholderVisible(false);

        if (textareaRef.current) {
            textareaRef.current.focus();
            setTimeout(() => {
                textareaRef.current.setSelectionRange(selectedText.length, selectedText.length);
            }, 10);
        }
    };

    // Framer motion variants for sliding pages
    const variants = {
        initial: { opacity: 0, x: 50 },
        animate: { opacity: 1, x: 0 },
        exit: { opacity: 0, x: -50 }
    };

    return (
        <div className="min-h-screen max-w-[375px] mx-auto bg-[#F9F8F6] relative overflow-x-hidden flex flex-col justify-between shadow-sm">
            {/* Header */}
            <header className="p-5 flex items-center justify-between z-10">
                {step > 1 ? (
                    <button onClick={prevStep} className="text-sm font-semibold tracking-tight border border-[#E5E5E5] px-3 py-1 rounded-full hover:bg-black hover:text-white transition-colors">
                        ← 뒤로
                    </button>
                ) : (
                    <a href="/" className="text-sm font-semibold tracking-tight border border-[#E5E5E5] px-3 py-1 rounded-full hover:bg-black hover:text-white transition-colors">
                        홈으로
                    </a>
                )}
                <span className="text-xs font-medium text-gray-400">Step {step} of 3</span>
            </header>

            {/* Content Area */}
            <div className="flex-1 px-6 pb-24 relative flex flex-col justify-center">
                <AnimatePresence mode="wait">
                    {/* STEP 1: Postcard */}
                    {step === 1 && (
                        <motion.div
                            key="step1"
                            variants={variants}
                            initial="initial"
                            animate="animate"
                            exit="exit"
                            transition={{ duration: 0.3 }}
                            className="w-full flex-1 flex flex-col items-center justify-center pt-4"
                        >
                            {/* Centered Microcopy */}
                            <div className={`text-center text-[#adb5bd] text-[12px] font-medium tracking-tight mb-4 transition-opacity duration-1000 ${isFlipped ? 'opacity-100' : 'opacity-0'}`}>
                                한 줄만 적어도 마음은 전달됩니다.
                            </div>

                            {/* 3D Flip Container */}
                            <div className="w-full aspect-[2313/1509] relative perspective-[1500px]" onClick={() => { if (!isFlipped) setIsFlipped(true); }}>
                                <motion.div
                                    className="w-full h-full relative preserve-3d shadow-2xl"
                                    animate={{ rotateY: isFlipped ? 180 : 0 }}
                                    transition={{ duration: 0.8, type: "spring", stiffness: 60, damping: 15 }}
                                >
                                    <div
                                        className="absolute inset-0 backface-hidden bg-[url('/assets/real-letter-front-page.webp')] bg-contain bg-no-repeat bg-center flex items-center justify-center cursor-pointer border border-[#E5E5E5] bg-[#F9F8F6]"
                                    >
                                        {!isFlipped && (
                                            <span className="text-black/60 font-semibold tracking-widest text-sm animate-pulse bg-white/60 px-5 py-3 rounded-full backdrop-blur-md shadow-sm">
                                                터치해서 엽서 작성하기
                                            </span>
                                        )}
                                    </div>

                                    {/* Back Face */}
                                    <div
                                        className="absolute inset-0 backface-hidden [transform:rotateY(180deg)] bg-[url('/assets/real-letter-back-page.png')] bg-contain bg-no-repeat bg-center flex flex-col border border-[#E5E5E5] bg-[#F9F8F6]"
                                    >
                                        <textarea
                                            ref={textareaRef}
                                            name="message"
                                            value={formData.message}
                                            onChange={handleChange}
                                            onKeyDown={handleKeyDown}
                                            onFocus={() => setIsPlaceholderVisible(false)}
                                            maxLength={150}
                                            placeholder=""
                                            style={{ fontFamily: fontMap[selectedFont], fontSize: `${dynamicFontSize}px` }}
                                            className={`w-full h-full bg-transparent resize-none outline-none text-[#1A1A1A] p-8 pt-10 overflow-hidden leading-loose text-base md:text-lg z-10 relative`}
                                        />
                                        {isPlaceholderVisible && formData.message.length === 0 && (
                                            <div
                                                className="absolute inset-0 p-8 pt-10 pointer-events-none text-black/30 leading-loose flex items-start"
                                                style={{
                                                    fontFamily: fontMap[selectedFont],
                                                    fontSize: `${dynamicFontSize}px`
                                                }}
                                            >
                                                {displayedText}
                                            </div>
                                        )}
                                    </div>
                                </motion.div>
                            </div>

                            {/* Tap-to-Adopt Carousel Area */}
                            <div className={`w-full mt-6 transition-all duration-700 ease-in-out ${isFlipped && formData.message.length === 0 ? 'opacity-100 max-h-[150px]' : 'opacity-0 max-h-0 overflow-hidden mb-0'}`}>
                                <div className="flex justify-center mb-3">
                                    <span className="text-[#adb5bd] text-[12px] font-medium tracking-tight">[ 이 문장으로 시작하기 ]</span>
                                </div>
                                <div className="w-full overflow-x-auto overflow-y-hidden hide-scrollbar flex space-x-3 px-1 py-1 snap-x">
                                    {templates.map((txt, idx) => (
                                        <button
                                            key={idx}
                                            onClick={() => handleTapToAdopt(txt, idx)}
                                            className="flex-shrink-0 snap-center text-[13px] bg-white border border-[#E5E5E5] px-4 py-2.5 rounded-full shadow-sm text-[#555555] hover:border-[#1A1A1A] hover:text-[#1A1A1A] transition-colors text-left"
                                        >
                                            {txt}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* Content below card */}
                            <div className="flex flex-col items-center w-full mt-4 opacity-0 animate-[fadeIn_0.5s_ease-out_forwards]" style={{ animationDelay: '0.4s' }}>
                                <div className="flex justify-center w-full mb-6">
                                    <p className="text-center text-sm font-medium text-gray-400">
                                        <span className={formData.message.length >= 150 ? 'text-red-500 font-bold' : ''}>{formData.message.length}</span> <span className="text-gray-300">/ 150</span>
                                    </p>
                                </div>

                                {/* Font Selection */}
                                <div className="flex space-x-6">
                                    {[
                                        { id: 'typewriter', name: 'Typewriter' },
                                        { id: 'editorial', name: 'Editorial' },
                                        { id: 'handwriting', name: 'Handwriting' }
                                    ].map(font => (
                                        <button
                                            key={font.id}
                                            onClick={() => setSelectedFont(font.id)}
                                            className={`text-[10px] font-bold uppercase tracking-widest pb-1 border-b transition-colors ${selectedFont === font.id ? 'border-[#1A1A1A] text-[#1A1A1A]' : 'border-transparent text-gray-400 hover:text-black'}`}
                                        >
                                            {font.name}
                                        </button>
                                    ))}
                                </div>

                                {/* Dynamic CTA Button */}
                                <button
                                    onClick={nextStep}
                                    disabled={!formData.message.trim() || formData.message.length > 150}
                                    className={`w-full mt-10 py-5 text-center font-black text-xl transition-colors shadow-sm disabled:cursor-not-allowed ${formData.message.length > 0 ? 'bg-[#E77115] text-white hover:bg-[#c25e11]' : 'bg-gray-200 text-gray-400'}`}
                                >
                                    {formData.message.length > 0 ? '이대로 엽서 보내기 ➔' : '마음을 먼저 적어주세요'}
                                </button>
                            </div>
                            <style>{`
                                @keyframes fadeIn {
                                    from { opacity: 0; transform: translateY(10px); }
                                    to { opacity: 1; transform: translateY(0); }
                                }
                            `}</style>
                        </motion.div>
                    )}

                    {/* STEP 2: Receiver Info */}
                    {step === 2 && (
                        <motion.div
                            key="step2"
                            variants={variants}
                            initial="initial"
                            animate="animate"
                            exit="exit"
                            transition={{ duration: 0.3 }}
                            className="w-full relative"
                        >
                            <h2 className="text-3xl font-extrabold mb-10 tracking-tight leading-tight">누구에게<br />보낼까요?</h2>

                            <div className="space-y-8">
                                <div className="flex flex-col">
                                    <label className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">받는 사람 이름</label>
                                    <input
                                        type="text"
                                        name="receiverName"
                                        value={formData.receiverName}
                                        onChange={handleChange}
                                        placeholder="홍길동"
                                        className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors"
                                    />
                                </div>
                                <div className="flex flex-col">
                                    <label className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">연락처</label>
                                    <input
                                        type="tel"
                                        name="receiverPhone"
                                        value={formData.receiverPhone}
                                        onChange={handleChange}
                                        placeholder="010-0000-0000"
                                        className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors"
                                    />
                                </div>

                                <div className="notice-box" style={{ backgroundColor: '#F8F9FA', padding: '12px', borderRadius: '8px', marginTop: '16px', fontSize: '14px', color: '#495057' }}>
                                    <p style={{ margin: '0', fontWeight: 'bold' }}>안내: 받는 분의 주소는 지금 몰라도 괜찮습니다.</p>
                                    <p style={{ margin: '4px 0 0 0', lineHeight: '1.4' }}>결제 완료 후 발송되는 알림톡을 통해 직접 천천히 입력하시거나, 받는 분께 익명 배송지 입력 링크를 전달할 수 있습니다.</p>
                                </div>
                            </div>



                            <button
                                onClick={() => {
                                    if (typeof window.sendTrackingEvent === 'function') {
                                        // Tracking Step 3.5: Checkout Reached (Post-address input)
                                        window.sendTrackingEvent('reach_checkout');
                                    }
                                    nextStep();
                                }}
                                disabled={!formData.receiverName || !formData.receiverPhone}
                                className="w-full mt-12 bg-[#1A1A1A] text-white py-4 text-center font-bold text-lg hover:bg-black transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
                            >
                                다음 ➔
                            </button>
                        </motion.div>
                    )}

                    {/* STEP 3: Sender Info & Payment */}
                    {step === 3 && (
                        <motion.div
                            key="step3"
                            variants={variants}
                            initial="initial"
                            animate="animate"
                            exit="exit"
                            transition={{ duration: 0.3 }}
                            className="w-full"
                        >
                            <h2 className="text-3xl font-extrabold mb-10 tracking-tight leading-tight">누가<br />보내는 건가요?</h2>

                            <div className="space-y-8">
                                <div className="flex flex-col">
                                    <label className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">보내는 사람 이름 (선택)</label>
                                    <input
                                        type="text"
                                        name="senderName"
                                        value={formData.senderName}
                                        onChange={handleChange}
                                        placeholder="김철수 (또는 익명)"
                                        className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors"
                                    />
                                </div>
                                <div className="flex flex-col">
                                    <label className="text-xs font-bold text-gray-400 mb-2 uppercase tracking-wide">연락처</label>
                                    <input
                                        type="tel"
                                        name="senderPhone"
                                        value={formData.senderPhone}
                                        onChange={handleChange}
                                        placeholder="010-0000-0000"
                                        className="bg-transparent border-b border-[#E5E5E5] pb-2 outline-none text-xl font-medium focus:border-black transition-colors"
                                    />
                                    <p className="text-xs text-gray-400 mt-2">결제 내역 및 발송 현황 안내를 위해 필요합니다.</p>
                                </div>
                            </div>

                            <button
                                data-gtm="submit"
                                onClick={() => {
                                    // Tracking Step 4: Final Payment Button Click
                                    try {
                                        window.sendTrackingEvent?.('click_payment');
                                    } finally {
                                        window.location.assign('/');
                                    }
                                }}
                                disabled={!formData.senderPhone}
                                className="w-full mt-16 bg-[#1A1A1A] text-white py-5 text-center font-black text-xl hover:bg-black transition-colors shadow-xl disabled:bg-gray-300 disabled:cursor-not-allowed"
                            >
                                결제하기 (₩3,900)
                            </button>
                        </motion.div>
                    )}
                </AnimatePresence>
            </div>
        </div>
    );
}

const root = createRoot(document.getElementById('root'));
root.render(<Wizard />);
