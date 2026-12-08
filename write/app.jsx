import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useMessageInput } from './message-input.js';
import { NameField, PhoneField, contactReady, normalizePhone } from './phone-field.jsx';
import { defaultSuggestions, recipientSuggestions } from './suggestions.js';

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
    const [wizardStep, setStep] = useState(checkout?.draft?.step ?? 1);
    const [review, setReview] = useState(() => checkout?.retry ? { mode: 'summary' } : checkout?.draft?.review ?? null);
    const editingMessage = review?.mode === 'message';
    const step = editingMessage ? 1 : wizardStep;
    const [retry, setRetry] = useState(checkout?.retry);
    const editTarget = useRef(editingMessage ? 'message' : null);
    const returnToMessageButton = useRef(editingMessage);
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
        if (checkout) return { ...defaults, ...checkout.draft?.formData };
        const saved = localStorage.getItem('letterave_formData');
        if (!saved) return defaults;
        try {
            const draft = JSON.parse(saved);
            return {
                ...defaults, ...draft,
                receiverPhone: normalizePhone(draft.receiverPhone),
                senderPhone: normalizePhone(draft.senderPhone),
            };
        } catch (e) {
            console.error('Failed to parse local storage', e);
            return defaults;
        }
    });

    // State for Postcard 3D flip (Step 1)
    const [isFlipped, setIsFlipped] = useState(editingMessage || Boolean(checkout?.draft?.formData?.message));
    const [recipient, setRecipient] = useState(null);
    const suggestions = recipientSuggestions[recipient] ?? defaultSuggestions;
    const [isPlaceholderVisible, setIsPlaceholderVisible] = useState(true);
    const textareaRef = useRef(null);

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

    useEffect(() => {
        if (checkout) checkout.saveDraft({ formData, step: wizardStep, review });
        else localStorage.setItem('letterave_formData', JSON.stringify(formData));
    }, [formData, wizardStep, review, checkout]);

    function focusEditTarget() {
        const field = editTarget.current === 'message' ? textareaRef.current :
            editTarget.current === 'checkout' ? document.querySelector('[data-gtm="submit"]') : null;
        if (field && !field.disabled) {
            field.focus();
            editTarget.current = null;
        }
    }

    function editMessage() {
        editTarget.current = 'message';
        returnToMessageButton.current = true;
        setIsFlipped(true);
        setReview({ mode: 'message', message: formData.message, selectedTemplate: formData.selectedTemplate });
    }

    function finishMessage(save) {
        if (save) setFormData(previous => ({ ...previous, message: review.message, selectedTemplate: review.selectedTemplate }));
        resetInputState();
        setReview({ mode: 'summary' });
        if (history.state?.postcardMessageEdit) history.back();
    }

    // Give the postcard editor a Back destination, including a draft reopened in a fresh tab.
    useEffect(() => {
        if (!editingMessage) return;
        if (!history.state?.postcardMessageEdit) {
            history.pushState({ ...history.state, postcardMessageEdit: true }, '');
        }
        function cancelOnBack() {
            if (!history.state?.postcardMessageEdit) {
                resetInputState();
                setReview({ mode: 'summary' });
            }
        }
        window.addEventListener('popstate', cancelOnBack);
        return () => window.removeEventListener('popstate', cancelOnBack);
    }, [editingMessage]);

    const updateField = (name, value) => setFormData(prev => ({ ...prev, [name]: value }));
    const receiverReady = contactReady('receiver', formData.receiverName, formData.receiverPhone);
    const paymentReady = receiverReady && contactReady('sender', formData.senderName, formData.senderPhone);
    const message = editingMessage ? review.message : formData.message;
    const updatePostcard = fields => {
        const update = previous => ({ ...previous, ...fields });
        if (editingMessage) setReview(update);
        else setFormData(update);
    };

    const nextStep = () => {
        if (step === 1 && !canContinueMessage) return;
        if (step === 1 && typeof window.sendTrackingEvent === 'function') {
            // Tracking Step 3: Complete Step 1 / Move to Step 2
            window.sendTrackingEvent('complete_write_step_1');
        }
        setStep((prev) => Math.min(prev + 1, 3));
    };
    const prevStep = () => setStep((prev) => Math.max(prev - 1, 1));

    // Dynamic Font Scaling Logic
    const [dynamicFontSize, setDynamicFontSize] = useState(18); // Default text-lg is 18px
    const { fieldProps, warning, resetInputState, canContinue: canContinueMessage } = useMessageInput(
        message,
        message => updatePostcard({ message }),
        dynamicFontSize <= 12,
    );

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
    }, [message, step]);

    function toggleRecipient(id) {
        setRecipient(current => current === id ? null : id);
        setIsPlaceholderVisible(true);
    }

    const handleTapToAdopt = (selectedText, index) => {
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
                {editingMessage || step > 1 ? (
                    <button onClick={editingMessage ? () => finishMessage(false) : prevStep} className="text-sm font-semibold tracking-tight border border-[#E5E5E5] px-3 py-1 rounded-full hover:bg-black hover:text-white transition-colors">
                        {editingMessage ? '수정 취소' : '← 뒤로'}
                    </button>
                ) : (
                    <a href="/" className="text-sm font-semibold tracking-tight border border-[#E5E5E5] px-3 py-1 rounded-full hover:bg-black hover:text-white transition-colors">
                        홈으로
                    </a>
                )}
                <span className="text-xs font-medium text-gray-400">{editingMessage ? '본문 수정' : `Step ${step} of 3`}</span>
            </header>

            {/* Content Area */}
            <div className="flex-1 px-6 pb-24 relative flex flex-col justify-center">
                {/* Review editing can reopen before the previous wizard panel finishes exiting. */}
                <AnimatePresence key={editingMessage ? 'review-editor' : 'wizard'} mode="wait">
                    {/* STEP 1: Postcard */}
                    {step === 1 && (
                        <motion.div
                            key="step1"
                            onAnimationComplete={focusEditTarget}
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
                                            <button type="button" className="text-black/60 font-semibold tracking-widest text-sm animate-pulse bg-white/60 px-5 py-3 rounded-full backdrop-blur-md shadow-sm">
                                                터치해서 엽서 작성하기
                                            </button>
                                        )}
                                    </div>

                                    {/* Back Face */}
                                    <div
                                        style={{ fontFamily: "'Gowun Dodum', sans-serif" }}
                                        className="absolute inset-0 backface-hidden [transform:rotateY(180deg)] bg-[url('/assets/real-letter-back-page.png')] bg-cover bg-no-repeat bg-center flex flex-col border border-[#E5E5E5] bg-[#F9F8F6]"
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
                                            className={`w-full h-full bg-transparent resize-none outline-none text-[#1A1A1A] p-8 pt-10 overflow-hidden leading-loose text-base md:text-lg z-10 relative`}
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
                                    onClick={editingMessage ? () => finishMessage(true) : nextStep}
                                    disabled={!canContinueMessage}
                                    className="mt-6"
                                >
                                    {editingMessage ? '수정 완료' : message.length > 0 ? '이대로 엽서 보내기 ➔' : '마음을 먼저 적어주세요'}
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
                            onAnimationComplete={focusEditTarget}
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
                                    <p style={{ margin: '4px 0 0 0', lineHeight: '1.4' }}>결제 완료 후 발송되는 알림톡을 통해 직접 천천히 입력하시거나, 받는 분께 익명 배송지 입력 링크를 전달할 수 있습니다.</p>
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
                            onAnimationComplete={focusEditTarget}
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
                                    description={checkout
                                        ? '이 번호로 보낸 결제 완료 메시지와 내 주문 링크는 개발 메시지함에서 확인할 수 있어요.'
                                        : '결제 내역 및 발송 현황 안내를 위해 필요합니다.'} />
                            </div>

                            <StepButton
                                data-gtm="submit"
                                onClick={() => {
                                    if (checkout) {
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
                                disabled={!paymentReady}
                                className="mt-16"
                            >
                                결제하기 (₩3,900)
                            </StepButton>
                        </motion.div>
                    )}
                </AnimatePresence>
                {review && !editingMessage && Review && (
                    <Review retry={retry} formData={formData} review={review} setReview={setReview}
                        canPay={paymentReady && canContinueMessage} onEditMessage={editMessage}
                        focusMessageEdit={returnToMessageButton.current}
                        onSaveContact={fields => setFormData(prev => ({ ...prev, ...fields }))}
                        onClose={() => {
                            returnToMessageButton.current = false;
                            setReview(null);
                            editTarget.current = 'checkout';
                            requestAnimationFrame(focusEditTarget);
                        }} />
                )}
            </div>
        </div>
    );
}
