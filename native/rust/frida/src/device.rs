use std::{
    marker::PhantomData,
    ptr::{self, NonNull},
};

use crate::{Error, Runtime, ffi, session::Session, util};

pub struct DeviceManager<'a> {
    pointer: NonNull<ffi::FridaDeviceManager>,
    _runtime: PhantomData<&'a Runtime>,
}

impl<'a> DeviceManager<'a> {
    pub fn new(_runtime: &'a Runtime) -> Result<Self, Error> {
        let pointer = NonNull::new(unsafe { ffi::frida_device_manager_new() })
            .ok_or(Error::Null("frida_device_manager_new"))?;
        Ok(Self { pointer, _runtime: PhantomData })
    }

    pub fn enumerate(&self) -> Result<Vec<Device<'a>>, Error> {
        let mut error = ptr::null_mut();
        let list = unsafe {
            ffi::frida_device_manager_enumerate_devices_sync(
                self.pointer.as_ptr(),
                ptr::null_mut(),
                &mut error,
            )
        };
        let list = util::check_ptr("frida_device_manager_enumerate_devices_sync", list, error)?;

        let size = unsafe { ffi::frida_device_list_size(list.as_ptr()) };
        let devices = (0..size).filter_map(|index| {
            let pointer = NonNull::new(unsafe { ffi::frida_device_list_get(list.as_ptr(), index) })?;
            Some(Device { pointer, _runtime: PhantomData })
        }).collect();
        unsafe { ffi::g_object_unref(list.as_ptr().cast()) };
        Ok(devices)
    }

    pub fn local_device(&self) -> Result<Device<'a>, Error> {
        let mut error = ptr::null_mut();
        // Request the built-in local device without waiting for other device providers.
        let device = unsafe {
            ffi::frida_device_manager_get_device_by_type_sync(
                self.pointer.as_ptr(),
                ffi::FRIDA_DEVICE_TYPE_LOCAL,
                0,
                ptr::null_mut(),
                &mut error,
            )
        };
        let pointer = util::check_ptr(
            "frida_device_manager_get_device_by_type_sync",
            device,
            error,
        )?;
        Ok(Device { pointer, _runtime: PhantomData })
    }
}

impl Drop for DeviceManager<'_> {
    fn drop(&mut self) {
        let mut error = ptr::null_mut();
        unsafe {
            ffi::frida_device_manager_close_sync(self.pointer.as_ptr(), ptr::null_mut(), &mut error)
        };
        if let Some(error) = unsafe { util::take_gerror("frida_device_manager_close_sync", error) } {
            eprintln!("{error}");
        }
        unsafe { ffi::g_object_unref(self.pointer.as_ptr().cast()) };
    }
}

pub struct Device<'a> {
    pointer: NonNull<ffi::FridaDevice>,
    _runtime: PhantomData<&'a Runtime>,
}

impl<'a> Device<'a> {
    pub fn name(&self) -> String {
        let pointer = unsafe { ffi::frida_device_get_name(self.pointer.as_ptr()) };
        unsafe { util::string_from_ptr(pointer) }
    }

    pub fn id(&self) -> String {
        let pointer = unsafe { ffi::frida_device_get_id(self.pointer.as_ptr()) };
        unsafe { util::string_from_ptr(pointer) }
    }

    pub fn is_local(&self) -> bool {
        unsafe {
            ffi::frida_device_get_dtype(self.pointer.as_ptr()) == ffi::FRIDA_DEVICE_TYPE_LOCAL
        }
    }

    pub fn attach<'d>(&'d self, pid: u32) -> Result<Session<'d>, Error> {
        self.attach_with_cancel(pid, None)
    }

    pub fn attach_with_cancel<'d>(
        &'d self,
        pid: u32,
        cancel: Option<&crate::Cancellable>,
    ) -> Result<Session<'d>, Error> {
        let mut error = ptr::null_mut();
        let cancellable = cancel.map_or(ptr::null_mut(), crate::Cancellable::as_ptr);
        let session = unsafe {
            ffi::frida_device_attach_sync(
                self.pointer.as_ptr(),
                pid,
                ptr::null_mut(),
                cancellable,
                &mut error,
            )
        };
        let session = util::check_ptr("frida_device_attach_sync", session, error)?;
        unsafe { Session::from_raw(session) }
    }
}

impl Drop for Device<'_> {
    fn drop(&mut self) {
        unsafe { ffi::g_object_unref(self.pointer.as_ptr().cast()) };
    }
}
