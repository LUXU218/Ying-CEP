"""Exercise the locked RoFormer chunk layout on CPU without trained weights."""

import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from separate_audio import load_checkpoint_weights, predict_vocals


CONFIG = {"audio": {"sample_rate": 44100}, "model": {"stft_hop_length": 441, "stft_n_fft": 2048},
          "inference": {"num_overlap": 1, "dim_t": 1101}}


class SeparationTests(unittest.TestCase):
    def test_stereo_overlap_and_tail(self):
        chunk = 255 * 441
        mix = np.zeros((chunk * 2 + 1, 2), np.float32)
        mix[:, 1] = 1
        outputs = iter((1, 2, 3))

        def predict(part):
            self.assertFalse(torch.is_grad_enabled())
            return part + next(outputs)

        with redirect_stdout(io.StringIO()) as log:
            actual = predict_vocals(predict, "cpu", mix, CONFIG)
        self.assertEqual(log.getvalue().splitlines(), ["progress=1/3", "progress=2/3", "progress=3/3"])
        window = np.hamming(chunk).astype(np.float32)[:, None]
        expected, weights = np.zeros_like(mix), np.zeros_like(mix)
        for index, start in enumerate((0, chunk, chunk + 1), 1):
            expected[start:start + chunk] += (mix[start:start + chunk] + index) * window
            weights[start:start + chunk] += window
        np.testing.assert_array_equal(actual, expected / weights)

    def test_tiny_clip_pads_for_stft_and_trims_to_original_length(self):
        def spectrum(part):
            window = torch.hann_window(2048)
            bins = torch.stft(part[0], 2048, 441, window=window, return_complex=True)
            return torch.istft(bins, 2048, 441, window=window, length=part.size(-1)).unsqueeze(0)

        mix = np.ones((33, 2), dtype=np.float32)
        with redirect_stdout(io.StringIO()):
            actual = predict_vocals(spectrum, "cpu", mix, CONFIG)
        self.assertEqual(actual.shape, mix.shape)
        self.assertTrue((actual > 0).all())

    def test_a_short_prediction_cannot_silently_zero_the_tail(self):
        with self.assertRaisesRegex(ValueError, "RoFormer returned"):
            predict_vocals(lambda part: part[..., :-1], "cpu", np.zeros((2049, 2), np.float32), CONFIG)

    def test_checkpoint_keeps_model_dtype_and_rejects_missing_keys(self):
        with TemporaryDirectory() as folder:
            file = Path(folder, "weights.pt")
            layer = torch.nn.Linear(3, 2)
            torch.save({"model": torch.nn.Linear(3, 2).double().state_dict()}, file)
            load_checkpoint_weights(torch, layer, file)
            self.assertEqual(layer.weight.dtype, torch.float32)
            torch.save({"weight": layer.weight}, file)
            with self.assertRaisesRegex(RuntimeError, "Missing key"):
                load_checkpoint_weights(torch, layer, file)


if __name__ == "__main__":
    unittest.main()
