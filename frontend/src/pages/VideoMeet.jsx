import React, { useEffect, useRef, useState } from 'react';
import io from 'socket.io-client';
import { Badge, Button, IconButton, TextField } from '@mui/material';
import VideocamIcon from '@mui/icons-material/Videocam';
import VideocamOffIcon from '@mui/icons-material/VideocamOff';
import CallEndIcon from '@mui/icons-material/CallEnd';
import MicIcon from '@mui/icons-material/Mic';
import MicOffIcon from '@mui/icons-material/MicOff';
import ScreenShareIcon from '@mui/icons-material/ScreenShare';
import StopScreenShareIcon from '@mui/icons-material/StopScreenShare';
import ChatIcon from '@mui/icons-material/Chat';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit';
import styles from '../styles/videoComponent.module.css';
import server from '../environment';

const server_url = server;

let connections = {};

const peerConfigConnections = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
    ],
};

function createBlackVideoTrack({ width = 640, height = 480 } = {}) {
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    canvas.getContext('2d').fillRect(0, 0, width, height);
    const stream = canvas.captureStream();
    return Object.assign(stream.getVideoTracks()[0], { enabled: false });
}

function createSilentAudioTrack() {
    const ctx = new AudioContext();
    const oscillator = ctx.createOscillator();
    const dst = oscillator.connect(ctx.createMediaStreamDestination());
    oscillator.start();
    ctx.resume();
    return Object.assign(dst.stream.getAudioTracks()[0], { enabled: false });
}

function createBlackSilenceStream() {
    return new MediaStream([createBlackVideoTrack(), createSilentAudioTrack()]);
}

function RemoteVideo({ stream, isScreen = false }) {
    const ref = useRef(null);

    useEffect(() => {
        if (ref.current && stream) {
            ref.current.srcObject = stream;
        }
    }, [stream]);

    return (
        <video
            ref={ref}
            autoPlay
            playsInline
            className={isScreen ? styles.screenVideo : styles.remoteVideo}
        />
    );
}

export default function VideoMeetComponent() {
    const socketRef = useRef(null);
    const socketIdRef = useRef(null);
    const localVideoref = useRef(null);
    const containerRef = useRef(null);
    const cameraStreamRef = useRef(null);
    const videoRef = useRef([]);

    const [audioAvailable, setAudioAvailable] = useState(true);
    const [video, setVideo] = useState(false);
    const [audio, setAudio] = useState(false);
    const [screen, setScreen] = useState(false);
    const [screenAvailable, setScreenAvailable] = useState(false);
    const [showModal, setModal] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);

    const [messages, setMessages] = useState([]);
    const [message, setMessage] = useState('');
    const [newMessages, setNewMessages] = useState(0);

    const [askForUsername, setAskForUsername] = useState(true);
    const [username, setUsername] = useState(() => localStorage.getItem('username') || '');
    const [videos, setVideos] = useState([]);

    // Request camera/mic permissions once on mount
    useEffect(() => {
        let mounted = true;

        const initPermissions = async () => {
            setScreenAvailable(Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia));

            let stream = null;
            let hasVideo = false;
            let hasAudio = false;

            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
                hasVideo = stream.getVideoTracks().length > 0;
                hasAudio = stream.getAudioTracks().length > 0;
            } catch {
                try {
                    stream = await navigator.mediaDevices.getUserMedia({ video: true });
                    hasVideo = stream.getVideoTracks().length > 0;
                } catch {
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                        hasAudio = stream.getAudioTracks().length > 0;
                    } catch {
                        stream = createBlackSilenceStream();
                    }
                }
            }

            if (!mounted) {
                stream.getTracks().forEach((t) => t.stop());
                return;
            }

            cameraStreamRef.current = stream;
            window.localStream = stream;
            setAudioAvailable(hasAudio);
            setVideo(hasVideo);
            setAudio(hasAudio);

            if (localVideoref.current) {
                localVideoref.current.srcObject = stream;
            }
        };

        initPermissions();

        const handleFsChange = () => {
            setIsFullscreen(Boolean(document.fullscreenElement));
        };
        document.addEventListener('fullscreenchange', handleFsChange);

        return () => {
            mounted = false;
            document.removeEventListener('fullscreenchange', handleFsChange);
            if (socketRef.current) {
                socketRef.current.disconnect();
            }
            Object.values(connections).forEach((pc) => {
                try {
                    pc.close();
                } catch {
                    // ignore
                }
            });
            connections = {};
            if (window.localStream) {
                window.localStream.getTracks().forEach((t) => t.stop());
            }
        };
    }, []);

    // Re-attach local stream whenever the video element mounts (lobby <-> meeting) or screen changes
    useEffect(() => {
        if (localVideoref.current && window.localStream) {
            localVideoref.current.srcObject = window.localStream;
        }
    }, [askForUsername, screen, videos.length]);

    const replaceTrackOnPeers = (kind, newTrack) => {
        Object.values(connections).forEach((pc) => {
            const sender = pc.getSenders().find((s) => s.track && s.track.kind === kind);
            if (sender && newTrack) {
                sender.replaceTrack(newTrack).catch((e) => console.log('replaceTrack error:', e));
            }
        });
    };

    const handleVideo = async () => {
        const nextVideo = !video;
        setVideo(nextVideo);

        if (screen) {
            if (cameraStreamRef.current) {
                cameraStreamRef.current.getVideoTracks().forEach((t) => {
                    t.enabled = nextVideo;
                });
            }
            return;
        }

        const audioTracks = window.localStream ? window.localStream.getAudioTracks() : [];

        if (!nextVideo) {
            // Stop real camera track so webcam LED turns off, and send a black track to peers
            if (window.localStream) {
                window.localStream.getVideoTracks().forEach((t) => t.stop());
            }
            if (cameraStreamRef.current) {
                cameraStreamRef.current.getVideoTracks().forEach((t) => t.stop());
            }
            const blackTrack = createBlackVideoTrack();
            const nextStream = new MediaStream([blackTrack, ...audioTracks]);
            cameraStreamRef.current = nextStream;
            window.localStream = nextStream;
            if (localVideoref.current) {
                localVideoref.current.srcObject = nextStream;
            }
            replaceTrackOnPeers('video', blackTrack);
        } else {
            try {
                const camStream = await navigator.mediaDevices.getUserMedia({ video: true });
                const newTrack = camStream.getVideoTracks()[0];
                if (newTrack) {
                    if (window.localStream) {
                        window.localStream.getVideoTracks().forEach((t) => t.stop());
                    }
                    const nextStream = new MediaStream([newTrack, ...audioTracks]);
                    cameraStreamRef.current = nextStream;
                    window.localStream = nextStream;
                    if (localVideoref.current) {
                        localVideoref.current.srcObject = nextStream;
                    }
                    replaceTrackOnPeers('video', newTrack);
                }
            } catch (e) {
                console.log('Camera re-enable error:', e);
                setVideo(false);
            }
        }
    };

    const handleAudio = async () => {
        const nextAudio = !audio;
        setAudio(nextAudio);

        if (window.localStream && window.localStream.getAudioTracks().length > 0) {
            window.localStream.getAudioTracks().forEach((track) => {
                track.enabled = nextAudio;
            });
        } else if (nextAudio && audioAvailable) {
            try {
                const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
                const newTrack = micStream.getAudioTracks()[0];
                if (newTrack) {
                    if (!window.localStream) window.localStream = new MediaStream();
                    window.localStream.addTrack(newTrack);
                    replaceTrackOnPeers('audio', newTrack);
                }
            } catch (e) {
                console.log(e);
                setAudio(false);
            }
        }
    };

    const stopScreenShare = () => {
        setScreen(false);
        const currentStream = window.localStream;
        const camStream = cameraStreamRef.current;

        if (currentStream && currentStream !== camStream) {
            currentStream.getTracks().forEach((t) => {
                // Only stop screen tracks; keep camera audio if reused
                if (!camStream || !camStream.getTracks().includes(t)) {
                    t.stop();
                }
            });
        }

        if (camStream) {
            camStream.getVideoTracks().forEach((t) => {
                t.enabled = video;
            });
            camStream.getAudioTracks().forEach((t) => {
                t.enabled = audio;
            });
            window.localStream = camStream;
            const camVideoTrack = camStream.getVideoTracks()[0];
            if (camVideoTrack) {
                replaceTrackOnPeers('video', camVideoTrack);
            }
            if (localVideoref.current) {
                localVideoref.current.srcObject = camStream;
            }
        }
    };

    const handleScreen = async () => {
        if (screen) {
            stopScreenShare();
            return;
        }

        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            return;
        }

        try {
            const displayStream = await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: false,
            });
            const screenTrack = displayStream.getVideoTracks()[0];
            if (!screenTrack) return;

            screenTrack.onended = () => {
                stopScreenShare();
            };

            const audioTracks = cameraStreamRef.current
                ? cameraStreamRef.current.getAudioTracks()
                : [];
            const combinedStream = new MediaStream([screenTrack, ...audioTracks]);

            window.localStream = combinedStream;
            if (localVideoref.current) {
                localVideoref.current.srcObject = combinedStream;
            }
            replaceTrackOnPeers('video', screenTrack);
            setScreen(true);
        } catch (e) {
            console.log('Screen share cancelled or failed:', e);
            setScreen(false);
        }
    };

    const toggleFullscreen = async () => {
        try {
            if (!document.fullscreenElement && containerRef.current) {
                await containerRef.current.requestFullscreen();
            } else if (document.fullscreenElement) {
                await document.exitFullscreen();
            }
        } catch (e) {
            console.log('Fullscreen error:', e);
        }
    };

    const addMessage = (data, sender, socketIdSender) => {
        setMessages((prevMessages) => [...prevMessages, { sender, data }]);
        if (socketIdSender !== socketIdRef.current) {
            setNewMessages((prev) => prev + 1);
        }
    };

    const gotMessageFromServer = (fromId, rawMessage) => {
        const signal = JSON.parse(rawMessage);
        if (fromId === socketIdRef.current || !connections[fromId]) return;

        if (signal.sdp) {
            connections[fromId]
                .setRemoteDescription(new RTCSessionDescription(signal.sdp))
                .then(() => {
                    if (signal.sdp.type === 'offer') {
                        connections[fromId]
                            .createAnswer()
                            .then((description) => {
                                connections[fromId]
                                    .setLocalDescription(description)
                                    .then(() => {
                                        socketRef.current.emit(
                                            'signal',
                                            fromId,
                                            JSON.stringify({ sdp: connections[fromId].localDescription })
                                        );
                                    })
                                    .catch((e) => console.log(e));
                            })
                            .catch((e) => console.log(e));
                    }
                })
                .catch((e) => console.log(e));
        }

        if (signal.ice) {
            connections[fromId]
                .addIceCandidate(new RTCIceCandidate(signal.ice))
                .catch((e) => console.log(e));
        }
    };

    const createPeerConnection = (socketListId) => {
        if (connections[socketListId]) {
            return connections[socketListId];
        }

        const pc = new RTCPeerConnection(peerConfigConnections);
        connections[socketListId] = pc;

        pc.onicecandidate = (event) => {
            if (event.candidate != null && socketRef.current) {
                socketRef.current.emit('signal', socketListId, JSON.stringify({ ice: event.candidate }));
            }
        };

        pc.ontrack = (event) => {
            const incomingStream =
                event.streams && event.streams[0]
                    ? event.streams[0]
                    : new MediaStream([event.track]);

            setVideos((prev) => {
                const exists = prev.some((v) => v.socketId === socketListId);
                const updated = exists
                    ? prev.map((v) => (v.socketId === socketListId ? { ...v, stream: incomingStream } : v))
                    : [
                          ...prev,
                          {
                              socketId: socketListId,
                              stream: incomingStream,
                              autoplay: true,
                              playsinline: true,
                          },
                      ];
                videoRef.current = updated;
                return updated;
            });
        };

        if (!window.localStream) {
            window.localStream = createBlackSilenceStream();
        }
        window.localStream.getTracks().forEach((track) => {
            pc.addTrack(track, window.localStream);
        });

        return pc;
    };

    const connectToSocketServer = () => {
        socketRef.current = io.connect(server_url, { secure: false });

        socketRef.current.on('signal', gotMessageFromServer);

        socketRef.current.on('connect', () => {
            socketIdRef.current = socketRef.current.id;
            socketRef.current.emit('join-call', window.location.href);

            socketRef.current.on('chat-message', addMessage);

            socketRef.current.on('user-left', (id) => {
                if (connections[id]) {
                    try {
                        connections[id].close();
                    } catch {
                        // ignore
                    }
                    delete connections[id];
                }
                setVideos((prev) => {
                    const updated = prev.filter((v) => v.socketId !== id);
                    videoRef.current = updated;
                    return updated;
                });
            });

            socketRef.current.on('user-joined', (id, clients) => {
                clients.forEach((socketListId) => {
                    if (socketListId === socketIdRef.current) return;
                    createPeerConnection(socketListId);
                });

                // Only the newly joined participant initiates offers to existing peers
                if (id === socketIdRef.current) {
                    Object.keys(connections).forEach((peerId) => {
                        if (peerId === socketIdRef.current) return;
                        const pc = connections[peerId];
                        pc.createOffer()
                            .then((description) => {
                                pc.setLocalDescription(description)
                                    .then(() => {
                                        socketRef.current.emit(
                                            'signal',
                                            peerId,
                                            JSON.stringify({ sdp: pc.localDescription })
                                        );
                                    })
                                    .catch((e) => console.log(e));
                            })
                            .catch((e) => console.log(e));
                    });
                }
            });
        });
    };

    const handleEndCall = () => {
        try {
            if (window.localStream) {
                window.localStream.getTracks().forEach((track) => track.stop());
            }
            if (cameraStreamRef.current) {
                cameraStreamRef.current.getTracks().forEach((track) => track.stop());
            }
        } catch {
            // ignore
        }
        if (socketRef.current) {
            socketRef.current.disconnect();
        }
        Object.values(connections).forEach((pc) => {
            try {
                pc.close();
            } catch {
                // ignore
            }
        });
        connections = {};
        window.location.href = '/';
    };

    const sendMessage = () => {
        if (!message.trim() || !socketRef.current) return;
        const senderName = username.trim() || localStorage.getItem('username') || 'Guest';
        socketRef.current.emit('chat-message', message, senderName);
        setMessage('');
    };

    const connect = () => {
        setAskForUsername(false);
        connectToSocketServer();
    };

    const hasRemoteVideos = videos.length > 0;
    // Show local stream as the full main stage when sharing screen OR when alone in call
    const localIsMainStage = screen || !hasRemoteVideos;

    return (
        <div ref={containerRef} className={styles.pageRoot}>
            {askForUsername ? (
                <div className={styles.lobbyContainer}>
                    <div className={styles.lobbyCard}>
                        <h2 className={styles.lobbyTitle}>Enter into Lobby</h2>
                        <div className={styles.lobbyControls}>
                            <TextField
                                id="outlined-basic"
                                label="Display Name"
                                placeholder="Enter your name"
                                value={username}
                                onChange={(e) => setUsername(e.target.value)}
                                variant="outlined"
                                size="small"
                            />
                            <Button variant="contained" onClick={connect}>
                                Connect
                            </Button>
                        </div>
                        <div className={styles.lobbyPreviewWrapper}>
                            <video
                                ref={localVideoref}
                                autoPlay
                                muted
                                playsInline
                                className={styles.lobbyPreviewVideo}
                            />
                        </div>
                    </div>
                </div>
            ) : (
                <div className={styles.meetVideoContainer}>
                    {/* Main Stage + Optional Chat */}
                    <div className={styles.stageRow}>
                        <div className={styles.videoStage}>
                            {localIsMainStage ? (
                                <div className={styles.mainVideoWrapper}>
                                    <video
                                        className={screen ? styles.mainScreenVideo : styles.mainFullVideo}
                                        ref={localVideoref}
                                        autoPlay
                                        muted
                                        playsInline
                                    />
                                    {!video && !screen && (
                                        <div className={styles.cameraOffOverlay}>
                                            <VideocamOffIcon style={{ fontSize: '3.2rem' }} />
                                            <span>Camera Off</span>
                                        </div>
                                    )}
                                </div>
                            ) : (
                                <div
                                    className={`${styles.conferenceView} ${
                                        videos.length === 1 ? styles.singleRemoteGrid : styles.multiRemoteGrid
                                    }`}
                                >
                                    {videos.map((v) => (
                                        <div key={v.socketId} className={styles.remoteTile}>
                                            <RemoteVideo stream={v.stream} />
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Picture-in-Picture strip: remote peers when sharing screen, OR local cam when remote peers are on main stage */}
                            {screen && hasRemoteVideos && (
                                <div className={styles.pipStrip}>
                                    {videos.map((v) => (
                                        <div key={v.socketId} className={styles.pipTile}>
                                            <RemoteVideo stream={v.stream} />
                                        </div>
                                    ))}
                                </div>
                            )}

                            {!localIsMainStage && (
                                <div className={styles.meetUserVideoWrapper}>
                                    <video
                                        className={styles.meetUserVideo}
                                        ref={localVideoref}
                                        autoPlay
                                        muted
                                        playsInline
                                    />
                                    {!video && (
                                        <div className={styles.pipCameraOff}>
                                            <VideocamOffIcon fontSize="small" />
                                            <span>Camera Off</span>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {showModal && (
                            <div className={styles.chatRoom}>
                                <div className={styles.chatContainer}>
                                    <h1 className={styles.chatHeader}>Chat</h1>
                                    <div className={styles.chattingDisplay}>
                                        {messages.length !== 0 ? (
                                            messages.map((item, index) => (
                                                <div style={{ marginBottom: '16px' }} key={index}>
                                                    <p style={{ fontWeight: 'bold', margin: 0 }}>{item.sender}</p>
                                                    <p style={{ margin: '4px 0 0 0' }}>{item.data}</p>
                                                </div>
                                            ))
                                        ) : (
                                            <p>No Messages Yet</p>
                                        )}
                                    </div>
                                    <div className={styles.chattingArea}>
                                        <TextField
                                            value={message}
                                            onChange={(e) => setMessage(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') sendMessage();
                                            }}
                                            id="chat-input"
                                            label="Enter Your chat"
                                            variant="outlined"
                                            size="small"
                                            fullWidth
                                        />
                                        <Button variant="contained" onClick={sendMessage}>
                                            Send
                                        </Button>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Bottom Control Bar */}
                    <div className={styles.buttonContainers}>
                        <IconButton
                            onClick={handleVideo}
                            title={video ? 'Turn Off Video' : 'Turn On Video'}
                            style={{ color: video ? 'white' : '#f87171' }}
                        >
                            {video ? <VideocamIcon /> : <VideocamOffIcon />}
                        </IconButton>

                        <IconButton onClick={handleEndCall} title="End Call" style={{ color: 'red' }}>
                            <CallEndIcon />
                        </IconButton>

                        <IconButton
                            onClick={handleAudio}
                            title={audio ? 'Mute Audio' : 'Unmute Audio'}
                            style={{ color: audio ? 'white' : '#f87171' }}
                        >
                            {audio ? <MicIcon /> : <MicOffIcon />}
                        </IconButton>

                        {screenAvailable && (
                            <IconButton
                                onClick={handleScreen}
                                title={screen ? 'Stop Sharing' : 'Share Screen / Tab'}
                                style={{ color: screen ? '#38bdf8' : 'white' }}
                            >
                                {screen ? <StopScreenShareIcon /> : <ScreenShareIcon />}
                            </IconButton>
                        )}

                        <IconButton
                            onClick={toggleFullscreen}
                            title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                            style={{ color: 'white' }}
                        >
                            {isFullscreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
                        </IconButton>

                        <Badge badgeContent={newMessages} max={999} color="warning">
                            <IconButton
                                onClick={() => {
                                    const next = !showModal;
                                    setModal(next);
                                    if (next) setNewMessages(0);
                                }}
                                title="Toggle Chat"
                                style={{ color: showModal ? '#38bdf8' : 'white' }}
                            >
                                <ChatIcon />
                            </IconButton>
                        </Badge>
                    </div>
                </div>
            )}
        </div>
    );
}
