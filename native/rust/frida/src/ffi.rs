use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};

#[repr(C)]
pub struct GError {
    pub domain: u32,
    pub code: c_int,
    pub message: *mut c_char,
}

macro_rules! opaque {
    ($name:ident) => {
        #[repr(C)]
        pub struct $name {
            _private: [u8; 0],
        }
    };
}

opaque!(FridaDeviceManager);
opaque!(FridaDeviceList);
opaque!(FridaDevice);
opaque!(FridaSession);
opaque!(FridaScript);
opaque!(FridaScriptOptions);
opaque!(FridaCrash);
opaque!(GCancellable);
opaque!(GBytes);
opaque!(GMainContext);

pub const FRIDA_DEVICE_TYPE_LOCAL: c_int = 0;

pub type GClosureNotify = Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>;

unsafe extern "C" {
    pub fn frida_init();
    pub fn frida_deinit();
    pub fn frida_version_string() -> *const c_char;

    pub fn frida_device_manager_new() -> *mut FridaDeviceManager;
    pub fn frida_device_manager_get_device_by_type_sync(
        manager: *mut FridaDeviceManager,
        kind: c_int,
        timeout: c_int,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    ) -> *mut FridaDevice;
    pub fn frida_device_manager_enumerate_devices_sync(
        manager: *mut FridaDeviceManager,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    ) -> *mut FridaDeviceList;
    pub fn frida_device_manager_close_sync(
        manager: *mut FridaDeviceManager,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    );
    pub fn frida_device_list_size(list: *mut FridaDeviceList) -> c_int;
    pub fn frida_device_list_get(list: *mut FridaDeviceList, index: c_int) -> *mut FridaDevice;

    pub fn frida_device_get_name(device: *mut FridaDevice) -> *const c_char;
    pub fn frida_device_get_id(device: *mut FridaDevice) -> *const c_char;
    pub fn frida_device_get_dtype(device: *mut FridaDevice) -> c_int;
    pub fn frida_device_attach_sync(
        device: *mut FridaDevice,
        pid: c_uint,
        options: *mut c_void,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    ) -> *mut FridaSession;

    pub fn frida_session_get_pid(session: *mut FridaSession) -> c_uint;
    pub fn frida_session_is_detached(session: *mut FridaSession) -> c_int;
    pub fn frida_session_detach_sync(
        session: *mut FridaSession,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    );
    pub fn frida_session_create_script_sync(
        session: *mut FridaSession,
        source: *const c_char,
        options: *mut FridaScriptOptions,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    ) -> *mut FridaScript;

    pub fn frida_script_options_new() -> *mut FridaScriptOptions;
    pub fn frida_script_options_set_name(options: *mut FridaScriptOptions, value: *const c_char);
    pub fn frida_script_load_sync(
        script: *mut FridaScript,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    );
    pub fn frida_script_unload_sync(
        script: *mut FridaScript,
        cancellable: *mut GCancellable,
        error: *mut *mut GError,
    );
    pub fn frida_script_is_destroyed(script: *mut FridaScript) -> c_int;
    pub fn frida_script_post(script: *mut FridaScript, json: *const c_char, data: *mut GBytes);

    pub fn g_cancellable_new() -> *mut GCancellable;
    pub fn g_cancellable_cancel(cancellable: *mut GCancellable);
    pub fn g_cancellable_is_cancelled(cancellable: *mut GCancellable) -> c_int;
    pub fn g_object_unref(object: *mut c_void);
    pub fn g_error_free(error: *mut GError);
    pub fn g_bytes_get_data(bytes: *mut GBytes, size: *mut usize) -> *const c_void;
    pub fn g_signal_connect_data(
        instance: *mut c_void,
        signal: *const c_char,
        handler: *mut c_void,
        data: *mut c_void,
        destroy_data: GClosureNotify,
        connect_flags: c_int,
    ) -> c_ulong;
    pub fn g_signal_handler_disconnect(instance: *mut c_void, handler_id: c_ulong);
    pub fn g_main_context_iteration(context: *mut GMainContext, may_block: c_int) -> c_int;
}
