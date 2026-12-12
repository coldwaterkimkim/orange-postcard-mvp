import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useMessageInput } from './message-input.js';
import { deleteDraft, readDraft, saveDraft } from '../mock/draft.js';
import { NameField, PhoneField, contactReady } from './phone-field.jsx';
import { defaultSuggestions, recipientSuggestions } from './suggestions.js';

const cardSize = 'w-full aspect-[2313/1509]';
const paperFace = 'absolute inset-0 flex flex-col border border-[#E5E5E5]';
const paperFont = { fontFamily: "'Gowun Dodum', sans-serif" };
const paperTextarea = 'w-full h-full bg-transparent resize-none outline-none text-[#1A1A1A] p-8 pt-10 overflow-hidden leading-loose text-base md:text-lg z-10 relative';

function StepButton({ className, children, ...props }) {
    const [pressed, setPressed] = useState(false);
    const release = () => setPressed(false);
    return (
        <button type="button" {...props} className={`postcard-cta w-full ${className}`}
            data-pressed={pressed || undefined}
            onPointerDown={event => {
                if (event.isPrimary && event.pointerType !== 'mouse') setPressed(true);
            }}
            onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release} onBlur={release}>
            {children}
        </button>
    );
}

function MotionPlaceholder({ starters, fontSize }) {
    const [text, setText] = useState(() => starters[0].slice(0, 1));

    useEffect(() => {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            setText(starters[0]);
            return;
        }

        let index = 0;
        let length = 0;
        let deleting = false;
        let timer;

        function tick() {
            const sentence = starters[index];
            length += deleting ? -1 : 1;
            setText(sentence.slice(0, length));
            let delay = 500 / sentence.length;
            if (length === sentence.length) {
                deleting = true;
                delay = 2000;
            } else if (length === 0) {
                deleting = false;
                index = (index + 1) % starters.length;
                delay = 500;
            }
            timer = window.setTimeout(tick, delay);
        }

        tick();
        return () => window.clearTimeout(timer);
    }, [starters]);

    return (
        <div aria-hidden="true" className="absolute inset-0 p-8 pt-10 pointer-events-none text-black/30 leading-loose overflow-hidden"
            style={{ fontSize }}>
            {text}
        </div>
    );
}

export default function Wizard({ checkout }) {
    const [draft] = useState(() => checkout ? checkout.draft : readDraft());
    const [step, setStep] = useState(draft?.step ?? 1);
    const [review, setReview] = useState(() => checkout?.retry ? { mode: 'summary' } : checkout?.draft?.review ?? null);
    const [retry, setRetry] = useState(checkout?.retry);
    const Review = checkout?.Review;
    const [formData, setFormData] = useState(() => {
        const defaults = {
            message: '',
            receiverName: '',
            receiverPhone: '',
            receiverAddressDetail: '',
            senderName: '',
            senderPhone: '',
            selectedTemplate: 'manual_typing'
        };
        return { ...defaults, ...draft?.formData };
    });

    // State for Postcard 3D flip (Step 1)
    const [isFlipped, setIsFlipped] = useState(Boolean(draft?.formData?.message));
    const [recipient, setRecipient] = useState(null);
    const suggestions = recipientSuggestions[recipient] ?? defaultSuggestions;
    const [isPlaceholderVisible, setIsPlaceholderVisible] = useState(true);
    const textareaRef = useRef(null);
    const reviewPaper = useRef(null);
    const editingBody = review?.mode === 'message';

    const metrics = checkout?.metrics;
    useEffect(() => metrics?.mount(), [metrics]);

    // Focus textarea after flip
    useEffect(() => {
        if (!checkout && isFlipped) {
            // Removed auto-focus so placeholders can be seen.
            // Tracking Step 2: Form Focus (Start Postcard)
            if (typeof window.sendTrackingEvent === 'function') {
                window.sendTrackingEvent('start_write_postcard');
            }
        }
    }, [isFlipped]);

    useEffect(() => {
        (checkout?.saveDraft ?? saveDraft)({ formData, step, review });
    }, [formData, step, review, checkout]);

    const updateField = (name, value) => setFormData(prev => ({ ...prev, [name]: value }));
    const receiverReady = contactReady('receiver', formData.receiverName, formData.receiverPhone);
    const paymentReady = receiverReady && contactReady('sender', formData.senderName, formData.senderPhone);
    const message = formData.message;
    const updatePostcard = fields => setFormData(previous => ({ ...previous, ...fields }));

    const nextStep = () => {
        if (step === 1 && !canContinueMessage) return;
        if (step === 1 && typeof window.sendTrackingEvent === 'function') {
            // Tracking Step 3: Complete Step 1 / Move to Step 2
            window.sendTrackingEvent('complete_write_step_1');
        }
        metrics?.next(message.length, message.split('\n').length);
        setStep((prev) => Math.min(prev + 1, 3));
    };
    const prevStep = () => {
        metrics?.back();
        setStep((prev) => Math.max(prev - 1, 1));
    };

    // Dynamic Font Scaling Logic
    const [dynamicFontSize, setDynamicFontSize] = useState(18); // Default text-lg is 18px
    const { fieldProps, warning, resetInputState, canContinue: canContinueMessage } = useMessageInput(
        message,
        message => {
            if (message) metrics?.begin('input');
            updatePostcard({ message });
        },
        overflowsPaper,
    );

    const paperMessage = editingBody ? review.message : message;
    useEffect(() => {
        const el = editingBody ? reviewPaper.current : textareaRef.current;
        if (el) {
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
    }, [paperMessage, editingBody, step]);

    function overflowsPaper(field, text) {
        const el = editingBody ? reviewPaper.current : field;
        if (!el || dynamicFontSize > 12) return false;
        // The writing field already contains this edit. The dialog uses the measured copy.
        if (el === field) return el.scrollHeight > el.clientHeight;
        el.value = text;
        const overflows = el.scrollHeight > el.clientHeight;
        el.value = review.message;
        return overflows;
    }

    function toggleRecipient(id) {
        setRecipient(current => current === id ? null : id);
        setIsPlaceholderVisible(true);
    }

    const handleTapToAdopt = (selectedText, index) => {
        metrics?.begin('example');
        resetInputState();
        updatePostcard({
            message: selectedText,
            selectedTemplate: recipient ? `${recipient}_${index + 1}` : `template_${index + 1}`,
        });
        setIsPlaceholderVisible(false);
        const field = textareaRef.current;
        field.focus({ preventScroll: true });
        field.setSelectionRange(field.value.length, field.value.length);
    };

    // Framer motion variants for sliding pages
    const variants = {
        initial: { opacity: 0, x: 50 },
        animate: { opacity: 1, x: 0 },
        exit: { opacity: 0, x: -50 }
    };

    return (
        <div className="min-h-screen max-w-[375px] mx-auto bg-[#F9F8F6] relative md:overflow-x-hidden flex flex-col justify-between md:shadow-sm">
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
                {(draft || message || receiverReady || paymentReady) && <button type="button"
                    className="text-xs text-gray-600 underline underline-offset-4 py-2 px-3"
                    onClick={() => { if (window.confirm('이 엽서의 본문과 연락처를 삭제할까요?')) deleteDraft(); }}>
                    초안 삭제
                </button>}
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
                            {isFlipped && (
                                <div role="group" aria-label="엽서 받는 대상" className="w-full mb-4 flex justify-center gap-1.5">
                                    {Object.entries(recipientSuggestions).map(([id, option]) => (
                                        <button key={id} type="button" aria-pressed={recipient === id}
                                            onClick={() => toggleRecipient(id)}
                                            className={`rounded-full border px-3.5 py-2 text-xs font-medium whitespace-nowrap transition-colors ${recipient === id
                                                ? 'border-[#1A1A1A] bg-[#1A1A1A] text-white'
                                                : 'border-[#E5E5E5] bg-white text-[#555555] hover:border-[#555555]'}`}>
                                            {option.label}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {/* 3D Flip Container */}
                            <div className={cardSize + ' relative perspective-[1500px]'} onClick={() => { if (!isFlipped) setIsFlipped(true); }}>
                                <motion.div
                                    className="w-full h-full relative preserve-3d shadow-2xl"
                                    animate={{ rotateY: isFlipped ? 180 : 0 }}
                                    transition={{ duration: 0.8, type: "spring", stiffness: 60, damping: 15 }}
                                >
                                    <div
                                        className="absolute inset-0 backface-hidden bg-[url('/assets/real-letter-front-page.webp')] bg-contain bg-no-repeat bg-center flex items-center justify-center cursor-pointer border border-[#E5E5E5] bg-[#F9F8F6]"
                                    >
                                        {!isFlipped && (
                                            <button type="button" className="text-black/60 font-semibold tracking-widest text-sm animate-pulse bg-white/60 px-5 py-3 rounded-full backdrop-blur-md shadow-sm">
                                                터치해서 엽서 작성하기
                                            </button>
                                        )}
                                    </div>

                                    {/* Back Face */}
                                    <div
                                        style={paperFont}
                                        className={paperFace + " backface-hidden [transform:rotateY(180deg)] bg-[url('/assets/real-letter-back-page.png')] bg-cover bg-no-repeat bg-center bg-[#F9F8F6]"}
                                    >
                                        <textarea
                                            ref={textareaRef}
                                            name="message"
                                            aria-label="엽서 본문"
                                            disabled={!isFlipped}
                                            {...fieldProps}
                                            onFocus={() => setIsPlaceholderVisible(false)}
                                            placeholder=""
                                            style={{ fontSize: dynamicFontSize }}
                                            className={paperTextarea}
                                        />
                                        {isFlipped && isPlaceholderVisible && !message && (
                                            <MotionPlaceholder key={recipient ?? 'default'} starters={suggestions.starters} fontSize={dynamicFontSize} />
                                        )}
                                    </div>
                                </motion.div>
                            </div>

                            {/* Tap-to-Adopt Carousel Area */}
                            {isFlipped && (
                                <div className="w-full mt-6">
                                    <p aria-live="polite" className="mb-3 text-center text-[#adb5bd] text-[12px] font-medium tracking-tight break-keep">
                                        {suggestions.prompt}
                                    </p>
                                    <div key={recipient ?? 'default'} className="starter-rail overflow-x-auto overflow-y-hidden hide-scrollbar flex space-x-3 py-1 md:px-1 md:w-full md:snap-x">
                                        {suggestions.starters.map((txt, idx) => (
                                            <button
                                                key={idx}
                                                onClick={() => handleTapToAdopt(txt, idx)}
                                                className="flex-shrink-0 whitespace-nowrap snap-center text-[13px] bg-white border border-[#E5E5E5] px-4 py-2.5 rounded-full shadow-sm text-[#555555] hover:border-[#1A1A1A] hover:text-[#1A1A1A] transition-colors text-left"
                                            >
                                                {txt}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Content below card */}
                            <div className="flex flex-col items-center w-full mt-4 opacity-0 animate-[fadeIn_0.5s_ease-out_forwards]" style={{ animationDelay: '0.4s' }}>
                                <div className="flex justify-center w-full">
                                    <p className="text-center text-sm font-medium text-gray-400">
                                        <span className={message.length >= 150 ? 'text-red-500 font-bold' : ''}>{message.length}</span> <span className="text-gray-300">/ 150</span>
                                    </p>
                                </div>

                                <p id="message-warning" role="status" className="text-center text-sm text-[#875012]">
                                    {warning}
                                </p>

                                {/* Dynamic CTA Button */}
                                <StepButton
                                    onClick={nextStep}
                                    onPointerDownCapture={e => { if (e.isPrimary && e.button === 0 && !canContinueMessage) metrics?.invalid('message'); }}
                                    disabled={!canContinueMessage}
                                    className="mt-6"
                                >
                                    {message.length > 0 ? '이대로 엽서 보내기 ➔' : '마음을 먼저 적어주세요'}
                                </StepButton>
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
                                <NameField role="receiver" value={formData.receiverName} onChange={updateField} />
                                <PhoneField name="receiverPhone" value={formData.receiverPhone} onChange={updateField} />

                                <div className="notice-box" style={{ backgroundColor: '#F8F9FA', padding: '12px', borderRadius: '8px', marginTop: '16px', fontSize: '14px', color: '#495057' }}>
                                    <p style={{ margin: '0', fontWeight: 'bold' }}>안내: 받는 분의 주소는 지금 몰라도 괜찮습니다.</p>
                                    <p style={{ margin: '4px 0 0 0', lineHeight: '1.4' }}>결제 후 직접 입력하거나, 받는 분께 주소 입력 링크를 보낼 수 있어요. 나중에 입력하려면 결제 안내 문자에서 내 엽서를 확인해 주세요.</p>
                                </div>
                            </div>



                            <StepButton
                                onClick={() => {
                                    if (typeof window.sendTrackingEvent === 'function') {
                                        // Tracking Step 3.5: Checkout Reached (Post-address input)
                                        window.sendTrackingEvent('reach_checkout');
                                    }
                                    nextStep();
                                }}
                                onPointerDownCapture={e => { if (e.isPrimary && e.button === 0 && !receiverReady) metrics?.invalid(formData.receiverName.trim() ? 'recipient_phone' : 'recipient_name'); }}
                                disabled={!receiverReady}
                                className="mt-12"
                            >
                                다음 ➔
                            </StepButton>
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
                                <NameField role="sender" value={formData.senderName} onChange={updateField} />
                                <PhoneField name="senderPhone" value={formData.senderPhone} onChange={updateField}
                                    description={checkout && window.__POSTCARD_PREVIEW__ === true
                                        ? '이 번호로 결제 안내와 내 엽서 확인 링크를 보내드려요.'
                                        : checkout
                                        ? '이 번호로 보낸 결제 완료 메시지와 내 주문 링크는 개발 메시지함에서 확인할 수 있어요.'
                                        : '결제 내역 및 발송 현황 안내를 위해 필요합니다.'} />
                            </div>

                            <StepButton
                                data-gtm="submit"
                                onClick={() => {
                                    if (checkout) {
                                        metrics?.next();
                                        setRetry('');
                                        setReview({ mode: 'summary' });
                                        return;
                                    }
                                    // Tracking Step 4: Final Payment Button Click
                                    try {
                                        window.sendTrackingEvent?.('click_payment');
                                    } finally {
                                        window.location.assign('/');
                                    }
                                }}
                                onPointerDownCapture={e => { if (e.isPrimary && e.button === 0 && !paymentReady) metrics?.invalid(formData.senderName?.trim() ? 'sender_phone' : 'sender_name'); }}
                                disabled={!paymentReady}
                                className="mt-16"
                            >
                                결제하기 (₩3,900)
                            </StepButton>
                        </motion.div>
                    )}
                </AnimatePresence>
                {editingBody && <div className="w-full h-0 overflow-hidden invisible" aria-hidden="true">
                    {/* Measure the same writing surface while the editable text stays legible in the dialog. */}
                    <div className={cardSize + ' relative'}><div className={paperFace} style={paperFont}>
                        <textarea ref={reviewPaper} disabled value={paperMessage} className={paperTextarea} />
                    </div></div>
                </div>}
                {review && Review && (
                    <Review retry={retry} formData={formData} review={review} setReview={setReview}
                        canPay={paymentReady && canContinueMessage} onSaveFields={updatePostcard} overflowsPaper={overflowsPaper}
                        onClose={() => {
                            metrics?.resume();
                            setReview(null);
                            requestAnimationFrame(() => document.querySelector('[data-gtm="submit"]')?.focus());
                        }} />
                )}
            </div>
        </div>
    );
}
