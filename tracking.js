window.sendTrackingEvent = function (eventName) {
    if (typeof window.va === 'function') {
        window.va('event', { name: eventName });
    }
};
