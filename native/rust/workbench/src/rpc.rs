use std::{
    cell::RefCell,
    env,
    ffi::OsString,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc::{Receiver, Sender, channel},
    thread::{self, JoinHandle},
};

use serde_json::Value;

const SERVICE: &str = "AeLocalizerService.exe";
pub(crate) const CONNECTION: &str = "workbench/connection";

pub(crate) struct Reply {
    pub tag: String,
    pub result: Result<Value, String>,
}

enum Message {
    Request(String, Value),
    Shutdown,
}

#[derive(Clone)]
pub(crate) struct Rpc(Sender<Message>);

impl Rpc {
    pub(crate) fn send(&self, tag: &str, request: Value) -> bool {
        self.0
            .send(Message::Request(tag.to_owned(), request))
            .is_ok()
    }
}

type ReplyHandler = Box<dyn FnMut(Reply)>;
thread_local! {
    static HANDLER: RefCell<Option<ReplyHandler>> = RefCell::new(None);
}

pub(crate) struct Connection {
    pub rpc: Rpc,
    thread: JoinHandle<io::Result<()>>,
}

impl Connection {
    pub(crate) fn start(handler: impl FnMut(Reply) + 'static) -> io::Result<Self> {
        HANDLER.with(|slot| *slot.borrow_mut() = Some(Box::new(handler)));
        let (send, receive) = channel();
        let thread = thread::Builder::new()
            .name("aelocalizer-service".into())
            .spawn(move || run_worker(receive))?;
        Ok(Self {
            rpc: Rpc(send),
            thread,
        })
    }

    pub(crate) fn finish(self) -> io::Result<()> {
        HANDLER.with(|slot| slot.borrow_mut().take());
        let _ = self.rpc.0.send(Message::Shutdown);
        self.thread
            .join()
            .unwrap_or_else(|_| Err(io::Error::other("工作台服务线程已中断")))
    }
}

fn sibling_path() -> io::Result<PathBuf> {
    Ok(env::current_exe()?.with_file_name(SERVICE))
}

fn command() -> io::Result<Command> {
    let path = sibling_path()?;
    let mut command = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(command)
}

pub(crate) fn forward_cli(args: &[OsString]) -> Result<u8, String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE, System::Console::*};
        // In a GUI-subsystem process, a direct terminal call can lack a console.
        unsafe {
            let output = GetStdHandle(STD_OUTPUT_HANDLE);
            if output.is_null() || output == INVALID_HANDLE_VALUE {
                AttachConsole(ATTACH_PARENT_PROCESS);
            }
        }
    }
    command()
        .and_then(|mut child| child.args(args).status())
        .map(|exit| {
            exit.code()
                .and_then(|code| u8::try_from(code).ok())
                .unwrap_or(1)
        })
        .map_err(|error| format!("无法运行工作台服务：{error}"))
}

fn dispatch(tag: impl Into<String>, result: Result<Value, String>) {
    let reply = Reply {
        tag: tag.into(),
        result,
    };
    let _ = slint::invoke_from_event_loop(move || {
        HANDLER.with(|slot| {
            if let Some(handler) = slot.borrow_mut().as_mut() {
                handler(reply);
            }
        });
    });
}

fn run_worker(messages: Receiver<Message>) -> io::Result<()> {
    let result = serve(messages);
    if let Err(error) = &result {
        dispatch(CONNECTION, Err(format!("工作台服务无法通信：{error}")));
    }
    result
}

fn serve(messages: Receiver<Message>) -> io::Result<()> {
    let mut child = command()?
        .args(["--serve", "--ui-pid", &std::process::id().to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut input = child.stdin.take().expect("service stdin");
    let mut output = BufReader::new(child.stdout.take().expect("service stdout"));
    dispatch(CONNECTION, Ok(Value::Null));

    let communicating = (|| {
        let mut line = String::new();
        while let Ok(message) = messages.recv() {
            let Message::Request(tag, request) = message else {
                break;
            };
            // A broken pipe ends the connection. Only service replies belong to the request tag.
            let result = exchange(&mut input, &mut output, &request, &mut line)?;
            dispatch(tag, result);
        }
        input.write_all(b"exit\n")?;
        input.flush()
    })();
    drop(input);
    // EOF lets the service finish an owned engine stop before exiting.
    let waited = child.wait().and_then(|status| {
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!("工作台服务退出状态：{status}")))
        }
    });
    communicating.and(waited)
}

fn exchange(
    input: &mut impl Write,
    output: &mut impl BufRead,
    request: &Value,
    line: &mut String,
) -> io::Result<Result<Value, String>> {
    serde_json::to_writer(&mut *input, request)?;
    input.write_all(b"\n")?;
    input.flush()?;
    line.clear();
    if output.read_line(line)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "工作台服务已退出",
        ));
    }
    let mut reply: Value = serde_json::from_str(line)?;
    match reply.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(Ok(reply["data"].take())),
        Some(false) => Ok(Err(reply["error"]
            .as_str()
            .unwrap_or("工作台请求失败")
            .to_owned())),
        None => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "工作台响应格式错误",
        )),
    }
}
