//
//  MusicVideoView.swift
//  Carmen — the music-video surface (Phase 5).
//
//  A plain UIView hosting an AVPlayerLayer for the muted picture player,
//  plus the AVPictureInPictureController that lets the picture keep
//  playing while the app is backgrounded or the user browses elsewhere
//  in the app (the audio background mode is already on, and the audio
//  keeps playing from the engine either way).
//
//  SwiftUI's VideoPlayer is deliberately NOT used here: it brings its
//  own transport controls and its own player lifecycle, and this picture
//  is driven entirely by the engine — play / pause / seek all come from
//  the audio master (Player.syncMusicVideo), never from the picture.
//  The controller is handed to the Player so the Now Playing PiP button
//  can drive it; the coordinator reports PiP state back the same way.
//  The controller is NOT auto-started on background
//  (`canStartPictureInPictureAutomaticallyFromInline` stays off): the
//  PiP button is the control, and background audio plays regardless.
//

import AVFoundation
import AVKit
import SwiftUI

struct MusicVideoView: UIViewRepresentable {
    let player: AVPlayer
    /// The Player keeps the controller so its PiP button can drive it.
    let onPiPControllerReady: (AVPictureInPictureController?) -> Void
    /// PiP state, for the button label (the OS overlay can close PiP too).
    let onPiPActiveChange: (Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPiPActiveChange: onPiPActiveChange)
    }

    func makeUIView(context: Context) -> MusicVideoPlayerView {
        let view = MusicVideoPlayerView(player: player, pipDelegate: context.coordinator)
        onPiPControllerReady(view.pictureInPictureController)
        return view
    }

    func updateUIView(_ view: MusicVideoPlayerView, context: Context) {
        view.updatePlayer(player)
        // The layer (and its controller) survive a player swap; a fresh
        // controller only ever appears on first build — re-reporting the
        // same one is harmless.
        onPiPControllerReady(view.pictureInPictureController)
    }

    final class Coordinator: NSObject, AVPictureInPictureControllerDelegate {
        private let onPiPActiveChange: (Bool) -> Void

        init(onPiPActiveChange: @escaping (Bool) -> Void) {
            self.onPiPActiveChange = onPiPActiveChange
        }

        func pictureInPictureControllerDidStartPictureInPicture(
            _ pictureInPictureController: AVPictureInPictureController
        ) {
            onPiPActiveChange(true)
        }

        func pictureInPictureControllerDidStopPictureInPicture(
            _ pictureInPictureController: AVPictureInPictureController
        ) {
            onPiPActiveChange(false)
        }
    }
}

/// The layer IS the view (AVPlayerLayer as `layerClass`), so there is no
/// sublayer to keep in frame — the view's own bounds are the picture.
final class MusicVideoPlayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }

    private var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }

    /// Nil on devices without PiP support — the Player's PiP button then
    /// reports that instead of opening anything.
    private(set) var pictureInPictureController: AVPictureInPictureController?

    init(player: AVPlayer, pipDelegate: AVPictureInPictureControllerDelegate?) {
        super.init(frame: .zero)
        backgroundColor = .black
        playerLayer.player = player
        playerLayer.videoGravity = .resizeAspect
        if AVPictureInPictureController.isPictureInPictureSupported() {
            let controller = AVPictureInPictureController(
                contentSource: .init(playerLayer: playerLayer)
            )
            controller.delegate = pipDelegate
            pictureInPictureController = controller
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func updatePlayer(_ player: AVPlayer) {
        if playerLayer.player !== player {
            playerLayer.player = player
        }
    }
}
