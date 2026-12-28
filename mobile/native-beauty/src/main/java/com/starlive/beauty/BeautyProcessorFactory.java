package com.starlive.beauty;

import com.oney.WebRTCModule.videoEffects.VideoFrameProcessor;
import com.oney.WebRTCModule.videoEffects.VideoFrameProcessorFactoryInterface;

/** RNW 155 要求每次建链路返回新的 processor；参数走 BeautySettings 共享。 */
public class BeautyProcessorFactory implements VideoFrameProcessorFactoryInterface {
    @Override
    public VideoFrameProcessor build() {
        return new BeautyProcessor();
    }
}
